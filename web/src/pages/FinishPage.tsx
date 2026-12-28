import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError, isMissingEndpoint, mediaUrl } from '../api/client'
import { batchSummary, cancelJobsBatch, retryAllJobsBatch, retryJobsBatch, runBatch } from '../api/batch'
import { DEMO_STYLES, isDemoProjectId } from '../api/demoData'
import {
  cancelJob,
  cancelRun,
  confirmGate,
  continueProduction,
  deleteDelivery,
  deliverProject,
  generateMusic,
  getFinish,
  getMusicPlan,
  getProject,
  listClips,
  listDeliveries,
  listGates,
  listMusic,
  listRuns,
  listSegments,
  pauseQueue,
  resumeQueue,
  retryJob,
  runFinish,
  validateFinish,
  type FinishValidateResp,
} from '../api/endpoints'
import type {
  Clip,
  FinishDelivery,
  FinishFile,
  FinishGetResp,
  FinishRunResp,
  GateResult,
  MusicItem,
  MusicPlan,
  ProjectSummary,
  Run,
  SegmentView,
} from '../api/types'
import { useApp } from '../state/AppContext'
import { useRoute, navigate } from '../lib/router'
import { cls, episodeCount, fmtDateTime, fmtRelative, styleLabel } from '../lib/format'
import {
  isActiveJob,
  isFailedJob,
  jobErrorText,
  jobProgressLabel,
  jobStageLabel,
  useNewFinishedJobRefresh,
  useProjectJobs,
} from '../lib/jobs'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import { EmptyState, ErrorCard, InlineNote, Skeleton, Spinner } from '../components/ui/ui'
import { Badge, Button, Checkbox, Field, Select, StatusBadge, Textarea, TextInput } from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

const TEMPLATE_OPTIONS = [
  { value: 'FT-STD-HARDSUB', label: 'FT-STD-HARDSUB · 标准硬字幕（默认）' },
  { value: 'FT-CARDS-HARDSUB', label: 'FT-CARDS-HARDSUB · 基础卡片 + 硬字幕' },
  { value: 'FT-MUSIC-1.25X', label: 'FT-MUSIC-1.25X · 配乐 + 1.25×' },
  { value: 'FT-RAW', label: 'FT-RAW · 无字幕裸档' },
]

const GATE_STATUS_TONE: Record<string, 'success' | 'warn' | 'danger' | 'neutral'> = {
  passed: 'success',
  pass: 'success',
  ok: 'success',
  warn: 'warn',
  warned: 'warn',
  pending: 'warn',
  failed: 'danger',
  fail: 'danger',
  error: 'danger',
  skipped: 'neutral',
  legacy: 'neutral',
}

function finishFileUrl(file: FinishFile): string | undefined {
  if (file.url) return mediaUrl(file.url)
  if (file.rel_path) return mediaUrl(file.rel_path.startsWith('/') ? file.rel_path : `/api/media/${file.rel_path}`)
  return undefined
}

function deliveryIdOf(d: FinishDelivery | null | undefined): string | undefined {
  return d?.delivery_id ?? d?.id
}

function fileSize(bytes?: number): string {
  if (bytes == null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function FinishPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const pid = route.segments[1] ?? ''
  const demo = isDemoProjectId(pid)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [project, setProject] = useState<ProjectSummary | null>(null)
  const [segments, setSegments] = useState<SegmentView[]>([])
  const [clips, setClips] = useState<Clip[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [gates, setGates] = useState<GateResult[]>([])
  const [gatesError, setGatesError] = useState<string | null>(null)
  const [finish, setFinish] = useState<FinishGetResp | null>(null)
  const [finishAvailable, setFinishAvailable] = useState<boolean | null>(null)
  const [finishError, setFinishError] = useState<string | null>(null)
  const [deliveries, setDeliveries] = useState<FinishDelivery[]>([])

  const [ep, setEp] = useState(1)
  const [template, setTemplate] = useState('FT-STD-HARDSUB')
  const [subtitles, setSubtitles] = useState(true)
  const [music, setMusic] = useState('')
  const [overwriteConfirm, setOverwriteConfirm] = useState(false)
  const [finishBusy, setFinishBusy] = useState(false)
  const [finishRunError, setFinishRunError] = useState<ApiError | null>(null)
  const [finishResult, setFinishResult] = useState<FinishRunResp | null>(null)
  const [deliverBusy, setDeliverBusy] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState<string | null>(null)
  const [deliverError, setDeliverError] = useState<ApiError | null>(null)
  const [deliverResult, setDeliverResult] = useState<Record<string, unknown> | null>(null)
  const [gateBusy, setGateBusy] = useState<string | null>(null)
  const [queueBusy, setQueueBusy] = useState(false)
  const [runBusy, setRunBusy] = useState<string | null>(null)
  const [validateResult, setValidateResult] = useState<FinishValidateResp | null>(null)
  // 批量操作：选集出成片/交付/继续生产 + 任务批量取消/重试
  const [batchBusy, setBatchBusy] = useState<string | null>(null)
  const [jobBatchBusy, setJobBatchBusy] = useState<string | null>(null)

  // ACE-Step 配乐：方案 / 列表 / 生成中状态（生成走 jobs 队列，进度复用下方 jobs 轮询）
  const [musicItems, setMusicItems] = useState<MusicItem[]>([])
  const [musicPlan, setMusicPlan] = useState<MusicPlan | null>(null)
  const [musicPlanError, setMusicPlanError] = useState<string | null>(null)
  const [musicLoading, setMusicLoading] = useState(false)
  const [musicGenerating, setMusicGenerating] = useState(false)
  const [musicGenError, setMusicGenError] = useState<ApiError | null>(null)
  const [musicForm, setMusicForm] = useState({
    tags: '',
    bpm: '',
    duration_sec: '',
    preset: 'turbo',
    instrumental: true,
    seed: '',
    lyrics: '',
  })

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const rawTemplate = template === 'FT-RAW'
  useEffect(() => {
    // FT-RAW is a bare reference: the backend forces subtitles/music off as
    // well, but mirror that in the form so the visible controls do not lie.
    if (rawTemplate) setSubtitles(false)
  }, [rawTemplate])

  const load = useCallback(async () => {
    if (!pid || demo) {
      setLoading(false)
      return
    }
    try {
      const [projRes, segRes, clipRes, runRes, gateRes] = await Promise.allSettled([
        getProject(pid),
        listSegments(pid),
        listClips(pid),
        listRuns(pid, 30),
        listGates(pid),
      ])
      if (projRes.status === 'rejected') throw projRes.reason
      if (!mounted.current) return
      const proj = projRes.value.project ?? ({ id: pid, title: pid, profile: 'red', content_rating: 'sfw', style: 'd25_c' } as ProjectSummary)
      setProject(proj)
      setSegments(segRes.status === 'fulfilled' ? segRes.value : [])
      setClips(clipRes.status === 'fulfilled' ? clipRes.value : [])
      setRuns(runRes.status === 'fulfilled' ? runRes.value : [])
      if (gateRes.status === 'fulfilled') {
        setGates(gateRes.value)
        setGatesError(null)
      } else {
        setGates([])
        setGatesError(errorText(gateRes.reason))
      }
      setError(null)
    } catch (e) {
      if (!mounted.current) return
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [pid, demo])

  const loadFinish = useCallback(async () => {
    if (!pid || demo) return
    try {
      const res = await getFinish(pid)
      if (!mounted.current) return
      setFinish(res)
      // 接口成功返回即视为可用；available=false 仅表示「尚无成片」，不是接口未就绪。
      setFinishAvailable(true)
      setFinishError(null)
      const list = res.deliveries ?? (res.latest ? [res.latest] : [])
      setDeliveries(list)
    } catch (e) {
      if (!mounted.current) return
      if (isMissingEndpoint(e)) {
        setFinishAvailable(false)
        setFinish(null)
        setFinishError('成片接口未就绪：GET /api/projects/{pid}/finish 返回 404（路由未注册或后端版本过旧）；本页运行中心/队列/闸门仍可用。')
      } else {
        setFinishAvailable(true)
        setFinishError(errorText(e))
      }
    }
  }, [pid, demo])

  const loadDeliveries = useCallback(async () => {
    if (!pid || demo) return
    try {
      const res = await listDeliveries(pid)
      if (!mounted.current) return
      if (Array.isArray(res.items) && res.items.length) setDeliveries(res.items)
    } catch {
      /* 交付列表接口未就绪时沿用 finish.latest/deliveries */
    }
  }, [pid, demo])

  const loadMusicItems = useCallback(async () => {
    if (!pid || demo) return
    try {
      const res = await listMusic(pid, ep)
      if (!mounted.current) return
      setMusicItems(res.items ?? [])
    } catch {
      /* 配乐列表接口未就绪时保留旧列表；不阻塞成片页 */
    }
  }, [pid, ep, demo])

  const loadMusicPlan = useCallback(async () => {
    if (!pid || demo) return
    setMusicLoading(true)
    try {
      const plan = await getMusicPlan(pid, ep)
      if (!mounted.current) return
      setMusicPlan(plan)
      setMusicForm({
        tags: plan.tags ?? '',
        bpm: plan.bpm != null ? String(plan.bpm) : '',
        duration_sec: plan.duration_sec != null ? String(plan.duration_sec) : '',
        preset: plan.preset ?? 'turbo',
        instrumental: plan.instrumental !== false,
        seed: '',
        lyrics: plan.lyrics ?? '',
      })
      setMusicPlanError(null)
    } catch (e) {
      if (mounted.current) setMusicPlanError(errorText(e))
    } finally {
      if (mounted.current) setMusicLoading(false)
    }
  }, [pid, ep, demo])

  useEffect(() => {
    void loadMusicPlan()
    void loadMusicItems()
  }, [loadMusicPlan, loadMusicItems])

  useEffect(() => {
    void load()
    void loadFinish()
    void loadDeliveries()
  }, [load, loadFinish, loadDeliveries])

  const { jobs, activeCount, refresh: refreshJobs } = useProjectJobs(pid && !demo ? pid : null)
  const refreshOnFinishedJob = useCallback(() => {
    void load()
    void loadFinish()
    void loadDeliveries()
    void loadMusicItems()
  }, [load, loadFinish, loadDeliveries, loadMusicItems])
  useNewFinishedJobRefresh(jobs, refreshOnFinishedJob)

  const prevActive = useRef(0)
  useEffect(() => {
    if (prevActive.current > 0 && activeCount === 0) {
      void load()
      void refreshJobs()
      void loadMusicItems()
    }
    prevActive.current = activeCount
  }, [activeCount, load, refreshJobs, loadMusicItems])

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

  useShellScope(
    project
      ? {
          profile: project.profile,
          content_rating: project.content_rating,
          style: project.style,
          scopeLabel: '成片与运行',
        }
      : null,
  )

  const worker = app.queue?.worker
  const comfyQ = app.queue?.comfy?.queue
  const comfyQueueBusy = Boolean(comfyQ?.busy)
  // 后端 /api/queue 区分「本工坊占用」与「外部占用」；旧后端无字段时按当前任务回退判断。
  const comfyOwnBusy = Boolean(app.queue?.comfy?.own_busy) || (comfyQueueBusy && Boolean(worker?.current_job_id))
  const comfyExternalBusy = Boolean(app.queue?.comfy?.external_busy) || (comfyQueueBusy && !comfyOwnBusy)
  const comfyAnyBusy = comfyOwnBusy || comfyExternalBusy
  const comfyOwnRunning = app.queue?.comfy?.own_running?.length ?? comfyQ?.running_count ?? 0
  const comfyOwnPending = app.queue?.comfy?.own_pending?.length ?? comfyQ?.pending_count ?? 0
  const comfyExtRunning = app.queue?.comfy?.external_running_count ?? comfyQ?.running_count ?? 0
  const comfyExtPending = app.queue?.comfy?.external_pending_count ?? comfyQ?.pending_count ?? 0
  const paused = Boolean(worker?.paused)
  const activeJobs = useMemo(() => jobs.filter(isActiveJob), [jobs])
  const failedJobs = useMemo(() => jobs.filter((j) => j.status === 'failed'), [jobs])
  // 可重试 = failed / cancelled / interrupted（与后端 /api/batch/jobs/retry 的 RETRYABLE 一致）
  const retryableJobs = useMemo(() => jobs.filter(isFailedJob), [jobs])
  const runningJob = useMemo(
    () => jobs.find((j) => j.id === worker?.current_job_id) ?? activeJobs.find((j) => j.status === 'running') ?? null,
    [jobs, worker?.current_job_id, activeJobs],
  )
  const musicJobs = useMemo(
    () => jobs.filter((j) => j.stage === 'music' && Number((j.params?.ep as number | string | undefined) ?? 1) === ep),
    [jobs, ep],
  )
  const activeMusicJob = useMemo(() => musicJobs.find(isActiveJob) ?? null, [musicJobs])
  const latestMusicJob = musicJobs[0] ?? null
  const musicPresetOptions = useMemo(() => {
    const presets = musicPlan?.available_presets?.length
      ? musicPlan.available_presets
      : [
          { id: 'turbo', label: 'turbo（默认）' },
          { id: 'xl', label: 'xl' },
          { id: 'gguf', label: 'gguf' },
          { id: 'gguf-xl', label: 'gguf-xl' },
        ]
    return presets.map((p) => ({ value: p.id, label: p.label ?? p.id }))
  }, [musicPlan])

  const latestDelivery = useMemo<FinishDelivery | null>(() => finish?.latest ?? deliveries[0] ?? null, [finish, deliveries])
  const epCount = Math.max(1, episodeCount(project))
  const epOptions = useMemo(
    () => Array.from({ length: epCount }, (_, i) => ({ value: String(i + 1), label: `第 ${i + 1} 集` })),
    [epCount],
  )

  const epClips = useMemo(() => clips.filter((c) => (c.ep ?? 1) === ep), [clips, ep])
  const epSegs = useMemo(() => segments.filter((s) => s.ep === ep), [segments, ep])
  const selectedClips = useMemo(() => epClips.filter((c) => c.status === 'selected'), [epClips])

  const hasExistingForEp = useMemo(() => {
    const all = [...deliveries, ...(finish?.deliveries ?? []), ...(latestDelivery ? [latestDelivery] : [])]
    return all.some((d) => Number(d.ep ?? 0) === ep)
  }, [deliveries, finish, latestDelivery, ep])

  /* ------------------------------------------------------ 批量选择状态 */
  // 成片/交付历史（含最新成片，去重）
  const deliveryList = useMemo(() => {
    const seen = new Set<string>()
    const out: FinishDelivery[] = []
    for (const d of [latestDelivery, ...deliveries]) {
      if (!d) continue
      const did = deliveryIdOf(d)
      if (did) {
        if (seen.has(did)) continue
        seen.add(did)
      }
      out.push(d)
    }
    return out
  }, [latestDelivery, deliveries])
  const deliveryIds = useMemo(
    () => deliveryList.map((d) => deliveryIdOf(d)).filter((id): id is string => Boolean(id)),
    [deliveryList],
  )
  const deliverySel = useBatchSelection(deliveryIds)
  const selectedDeliveryIds = deliverySel.selectedIds

  // 多选集（批量出成片/交付/继续生产）
  const epIds = useMemo(() => epOptions.map((o) => o.value), [epOptions])
  const epSel = useBatchSelection(epIds)
  const selectedEpNums = useMemo(
    () =>
      epSel.selectedIds
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= epCount)
        .sort((a, b) => a - b),
    [epSel.selectedIds, epCount],
  )

  // 运行中心任务（表内前 40 条可勾选；一键全部操作覆盖本项目全部任务）
  const displayJobs = useMemo(() => jobs.slice(0, 40), [jobs])
  const actionableDisplayIds = useMemo(
    () => displayJobs.filter((j) => isActiveJob(j) || isFailedJob(j)).map((j) => j.id),
    [displayJobs],
  )
  const jobSel = useBatchSelection(actionableDisplayIds)
  const selectedJobs = useMemo(() => displayJobs.filter((j) => jobSel.selected.has(j.id)), [displayJobs, jobSel.selected])
  const selectedActiveJobs = useMemo(() => selectedJobs.filter(isActiveJob), [selectedJobs])
  const selectedRetryableJobs = useMemo(() => selectedJobs.filter(isFailedJob), [selectedJobs])

  const toastErr = (title: string, e: unknown) => {
    const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
    app.toast(title, {
      tone: 'danger',
      detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
    })
  }

  const musicPayload = (force: boolean, randomSeed: boolean) => {
    const bpm = musicForm.bpm.trim() ? Number(musicForm.bpm) : undefined
    const duration = musicForm.duration_sec.trim() ? Number(musicForm.duration_sec) : undefined
    const seed = randomSeed
      ? Math.floor(Math.random() * 2_000_000_000)
      : musicForm.seed.trim()
        ? Number(musicForm.seed)
        : undefined
    if (bpm !== undefined && !Number.isFinite(bpm)) {
      app.toast('BPM 需为数字', { tone: 'warn', detail: '留空则按情绪自动' })
      return null
    }
    if (duration !== undefined && !Number.isFinite(duration)) {
      app.toast('时长需为数字', { tone: 'warn', detail: '留空则跟随成片时长' })
      return null
    }
    if (seed !== undefined && !Number.isFinite(seed)) {
      app.toast('seed 需为数字', { tone: 'warn' })
      return null
    }
    return {
      ep,
      tags: musicForm.tags.trim() || undefined,
      bpm,
      duration_sec: duration,
      preset: musicForm.preset,
      instrumental: musicForm.instrumental,
      seed,
      force,
      lyrics: musicForm.instrumental ? undefined : musicForm.lyrics.trim() || undefined,
    }
  }

  const doGenerateMusic = async (force = false, randomSeed = false) => {
    if (!pid || demo) return
    const payload = musicPayload(force, randomSeed)
    if (!payload) return
    setMusicGenerating(true)
    setMusicGenError(null)
    try {
      const res = await generateMusic(pid, payload)
      if (res.plan) setMusicPlan(res.plan)
      app.toast(res.reused ? '配乐任务已存在' : '配乐已加入队列', {
        tone: 'success',
        detail: res.reused
          ? '同上下文/同 seed 已有任务，未重复占用 GPU；可在下方列表试听'
          : `任务 ${res.job_ids?.[0]?.slice(-8) ?? '—'} · 生成中可继续其他操作，完成后在下方试听`,
      })
      await Promise.all([refreshJobs(), app.refreshQueue(), loadMusicItems()])
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setMusicGenError(err)
      app.toast('配乐生成提交失败', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setMusicGenerating(false)
    }
  }

  const useMusicItem = (m: MusicItem) => {
    const path = m.rel_path || m.path || ''
    if (!path) return
    setMusic(path)
    app.toast('已放入配乐路径', {
      tone: 'success',
      detail: `${m.title ?? m.filename ?? '配乐'} · 点「生成成片」输出 1x_music / 1.25x_music`,
    })
  }

  const refreshMusicPlan = () => {
    void loadMusicPlan()
    void loadMusicItems()
  }

  const doFinish = async (forceConfirm = false) => {
    if (batchBusy) return
    setFinishBusy(true)
    setFinishRunError(null)
    setFinishResult(null)
    setDeliverError(null)
    try {
      const res = await runFinish(pid, {
        ep,
        template,
        subtitles,
        music: music.trim() || undefined,
        confirm: forceConfirm || overwriteConfirm || !hasExistingForEp ? true : false,
      })
      setFinishResult(res)
      setOverwriteConfirm(false)
      app.toast('成片生成完成', {
        tone: 'success',
        detail: `第 ${res.ep ?? ep} 集 · ${res.files?.length ?? 0} 个交付档 · ${res.subtitles?.cues ?? 0} 条字幕 · ${Number(res.duration_sec ?? 0).toFixed(1)}s`,
        scope: res.delivery_id ? `delivery ${res.delivery_id}` : undefined,
      })
      await Promise.all([loadFinish(), loadDeliveries(), load(), refreshJobs()])
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.code === 'E_CONFIRM_REQUIRED' || err.status === 409) {
        setOverwriteConfirm(false)
        setFinishRunError(
          new ApiError('E_CONFIRM_REQUIRED', err.message || '覆盖已有成片需要确认', {
            fix: '勾选「覆盖已有成片（confirm:true）」后重新生成；旧交付将被新交付替代',
            details: err.details,
          }),
        )
        app.toast('覆盖已有成片需确认', { tone: 'warn', detail: '勾选「覆盖已有成片」后再点生成' })
      } else if (isMissingEndpoint(err)) {
        setFinishAvailable(false)
        setFinishRunError(
          new ApiError('E_NOT_IMPLEMENTED', '成片接口未就绪（404）', {
            fix: 'POST /api/projects/{pid}/finish 未注册或路径有误；请确认后端版本后刷新本页；运行中心/队列/闸门当前可用',
          }),
        )
      } else {
        setFinishRunError(err)
      }
    } finally {
      setFinishBusy(false)
    }
  }

  const doDeliver = async () => {
    if (batchBusy) return
    setDeliverBusy(true)
    setDeliverError(null)
    setDeliverResult(null)
    try {
      const res = await deliverProject(pid, { ep, delivery_id: deliveryIdOf(latestDelivery) })
      setDeliverResult(res)
      app.toast('交付已生成', { tone: 'success', detail: `第 ${ep} 集 · 交付包与清单已写入 exports/（旧交付保留）` })
      await Promise.all([loadDeliveries(), loadFinish()])
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (isMissingEndpoint(err)) {
        setDeliverError(new ApiError('E_NOT_IMPLEMENTED', '交付接口未就绪（404）', { fix: 'POST /api/projects/{pid}/deliver 未注册或路径有误；成片文件仍可在上方播放/下载' }))
      } else {
        setDeliverError(err)
      }
    } finally {
      setDeliverBusy(false)
    }
  }

  const doDeleteDelivery = async (d: FinishDelivery) => {
    if (demo) return
    const did = deliveryIdOf(d)
    if (!did) return
    if (!window.confirm(`删除成片/交付 ${did}？\n\n将删除成片视频、字幕、报告和交付记录；若它是已交付清单指向的成片，清单也会移除。该操作不可恢复。`)) return
    setDeleteBusy(did)
    try {
      await deleteDelivery(pid, did, true)
      app.toast(`已删除成片 ${did}`, { tone: 'success', detail: '成片文件、字幕、报告和交付记录已删除' })
      await Promise.all([loadFinish(), loadDeliveries(), load(), refreshJobs()])
    } catch (e) {
      toastErr('删除成片失败', e)
    } finally {
      setDeleteBusy(null)
    }
  }

  const doDeleteSelectedDeliveries = async () => {
    if (demo) return
    const known = new Set<string>(deliveryIds)
    const ids = selectedDeliveryIds.filter((id) => known.has(id))
    if (!ids.length) return
    if (!window.confirm(`批量删除选中的 ${ids.length} 个成片/交付？\n\n将删除成片视频、字幕、报告和交付记录；对应清单会一并移除。不可恢复。`)) return
    setDeleteBusy('batch')
    let ok = 0
    const errors: string[] = []
    try {
      for (const did of ids) {
        try {
          await deleteDelivery(pid, did, true)
          ok += 1
        } catch (e) {
          errors.push(`${did}: ${errorText(e)}`)
        }
      }
      app.toast(`批量删除成片：成功 ${ok}，失败 ${errors.length}`, {
        tone: errors.length ? 'warn' : 'success',
        detail: errors.length ? errors.slice(0, 3).join('；') : '成片文件、字幕、报告和交付记录已删除',
      })
      deliverySel.clear()
      await Promise.all([loadFinish(), loadDeliveries(), load(), refreshJobs()])
    } finally {
      setDeleteBusy(null)
    }
  }

  /* ------------------------------------------------------ 批量出成片 / 交付 / 继续生产 */
  const doBatchFinish = async () => {
    if (!pid || demo || batchBusy || finishBusy) return
    const eps = selectedEpNums
    if (!eps.length) return
    const all = [...deliveries, ...(finish?.deliveries ?? []), ...(latestDelivery ? [latestDelivery] : [])]
    const existingEps = eps.filter((n) => all.some((d) => Number(d.ep ?? 0) === n))
    const paramText = `模板 ${template}${rawTemplate ? '（FT-RAW 裸档）' : subtitles ? ' · 烧录字幕' : ' · 不烧字幕'}${
      rawTemplate ? '' : music.trim() ? ` · 配乐 ${music.trim()}` : ' · 不配乐'
    }`
    if (
      !window.confirm(
        `批量生成成片：第 ${eps.join('、')} 集（共 ${eps.length} 集）\n\n${paramText}\n${
          existingEps.length ? `其中第 ${existingEps.join('、')} 集已有成片：将覆盖生成（旧版本文件保留在新时间戳目录）。\n` : ''
        }逐集串行执行，请保持页面打开。确认开始？`,
      )
    )
      return
    setBatchBusy('finish')
    setFinishRunError(null)
    try {
      const r = await runBatch(
        eps,
        (n) => runFinish(pid, { ep: n, template, subtitles, music: music.trim() || undefined, confirm: true }),
        { keyOf: (n) => `第 ${n} 集` },
      )
      const sum = batchSummary('批量出成片', r)
      app.toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? `已完成第 ${eps.join('、')} 集；交付档与历史已刷新`,
      })
      await Promise.all([loadFinish(), loadDeliveries(), load(), refreshJobs()])
    } catch (e) {
      toastErr('批量出成片失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const doBatchDeliver = async () => {
    if (!pid || demo || batchBusy || deliverBusy) return
    const eps = selectedEpNums
    if (!eps.length) return
    if (
      !window.confirm(
        `批量交付：第 ${eps.join('、')} 集（共 ${eps.length} 集）\n\n各集取最新成片复制到 exports/ 并写交付清单；没有成片的集会失败并在结果中报告。确认开始？`,
      )
    )
      return
    setBatchBusy('deliver')
    setDeliverError(null)
    try {
      const r = await runBatch(eps, (n) => deliverProject(pid, { ep: n }), { keyOf: (n) => `第 ${n} 集` })
      const sum = batchSummary('批量交付', r)
      app.toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? `已交付第 ${eps.join('、')} 集；旧交付保留`,
      })
      await Promise.all([loadDeliveries(), loadFinish()])
    } catch (e) {
      toastErr('批量交付失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const doBatchContinue = async () => {
    if (!pid || demo || batchBusy) return
    const eps = selectedEpNums
    if (!eps.length) return
    if (
      !window.confirm(
        `批量继续生产：第 ${eps.join('、')} 集（共 ${eps.length} 集）\n\n逐集推进下一缺失阶段（资产→关键帧→视频）；每次只推进一步，完成后可再次点击继续。进行中的同阶段任务会被复用。确认开始？`,
      )
    )
      return
    setBatchBusy('continue')
    try {
      const r = await runBatch(eps, (n) => continueProduction(pid, { ep: n }), { keyOf: (n) => `第 ${n} 集` })
      const sum = batchSummary('批量继续生产', r)
      const detail = r.results
        .map((res, i) => {
          if (!res) return null
          const stageText = res.stage ? jobStageLabel(res.stage) : res.message ?? '已完成'
          return `第 ${eps[i]} 集：${stageText}${res.reused ? '（复用）' : ''}`
        })
        .filter((x): x is string => Boolean(x))
        .join('；')
      app.toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? (detail || '已入队；完成后自动刷新'),
      })
      await Promise.all([refreshJobs(), app.refreshQueue(), load()])
    } catch (e) {
      toastErr('批量继续生产失败', e)
    } finally {
      setBatchBusy(null)
    }
  }

  const doValidate = async () => {
    setGateBusy('validate')
    try {
      const res = await validateFinish(pid, { ep })
      setValidateResult(res)
      app.toast(res.ok ? '校验通过' : '校验发现问题', {
        tone: res.ok ? 'success' : 'warn',
        detail: `${res.passed ?? 0} 项通过 · ${res.failed ?? 0} 项失败 · ${res.warnings?.length ?? 0} 条警告`,
      })
      await load()
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (isMissingEndpoint(err)) {
        app.toast('校验接口未就绪', { tone: 'info', detail: 'POST /api/projects/{pid}/finish/validate 尚未注册；下方闸门列表来自 /gates' })
      } else {
        toastErr('校验失败', e)
      }
    } finally {
      setGateBusy(null)
    }
  }

  const doConfirmGate = async (g: GateResult) => {
    setGateBusy(g.id)
    try {
      await confirmGate(g.id)
      app.toast('已确认闸门警告', { tone: 'success', detail: `${g.gate} · ${g.id.slice(-8)} · accepted_warnings 已落库` })
      await load()
    } catch (e) {
      toastErr('确认闸门失败', e)
    } finally {
      setGateBusy(null)
    }
  }

  const doTogglePause = async () => {
    setQueueBusy(true)
    try {
      if (paused) await resumeQueue()
      else await pauseQueue()
      app.toast(paused ? '队列已恢复' : '队列已暂停', { tone: 'info', detail: paused ? 'Worker 将重新领取排队任务' : '当前运行任务继续；后续任务暂停领取' })
      await app.refreshQueue()
    } catch (e) {
      toastErr('队列操作失败', e)
    } finally {
      setQueueBusy(false)
    }
  }

  const doCancelJob = async (jid: string) => {
    setRunBusy(`job-${jid}`)
    try {
      await cancelJob(jid)
      app.toast('已请求取消任务', { tone: 'info', detail: `${jid.slice(-8)} · 旧版保留` })
      await refreshJobs()
      await app.refreshQueue()
      await load()
    } catch (e) {
      toastErr('取消任务失败', e)
    } finally {
      setRunBusy(null)
    }
  }

  const doRetryJob = async (jid: string) => {
    setRunBusy(`job-${jid}`)
    try {
      await retryJob(jid)
      app.toast('已重试任务', { tone: 'success', detail: `${jid.slice(-8)} · 已重新入队` })
      await refreshJobs()
      await app.refreshQueue()
    } catch (e) {
      toastErr('重试任务失败', e)
    } finally {
      setRunBusy(null)
    }
  }

  const doCancelRun = async (rid: string) => {
    setRunBusy(`run-${rid}`)
    try {
      await cancelRun(rid)
      app.toast('已请求取消运行', { tone: 'info', detail: `run ${rid.slice(-8)} · 旧版保留` })
      await Promise.all([load(), refreshJobs(), app.refreshQueue()])
    } catch (e) {
      toastErr('取消运行失败', e)
    } finally {
      setRunBusy(null)
    }
  }

  /* ------------------------------------------------------ 任务批量取消 / 重试 */
  const refreshAfterJobBatch = async (): Promise<void> => {
    await Promise.all([refreshJobs(), app.refreshQueue(), load()])
  }

  const doCancelAllActiveJobs = async () => {
    if (!pid || demo || jobBatchBusy) return
    if (!activeJobs.length) {
      app.toast('当前没有排队/运行中任务', { tone: 'info' })
      return
    }
    if (
      !window.confirm(
        `取消本项目全部排队/运行中任务（当前列表 ${activeJobs.length} 个）？\n\n排队任务立即取消；运行中的任务会协作式取消（等待 ComfyUI 确认）；旧版与结果保留。`,
      )
    )
      return
    setJobBatchBusy('cancel-all')
    try {
      // 后端 /api/batch/jobs/cancel 的 all:true 需要配 project_id（只取消本项目），不会波及其他项目。
      const res = await cancelJobsBatch([], { projectId: pid, all: true, confirm: true })
      app.toast(`批量取消任务：已取消 ${res.cancelled} 个`, {
        tone: res.errors.length ? 'warn' : 'info',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : `其中 ${res.requested} 个运行中已请求取消；旧版保留`,
      })
      jobSel.clear()
      await refreshAfterJobBatch()
    } catch (e) {
      toastErr('批量取消任务失败', e)
    } finally {
      setJobBatchBusy(null)
    }
  }

  const doRetryAllFailedJobs = async () => {
    if (!pid || demo || jobBatchBusy) return
    if (!retryableJobs.length) {
      app.toast('当前没有可重试的失败/取消/中断任务', { tone: 'info' })
      return
    }
    if (
      !window.confirm(
        `重试本项目全部 ${retryableJobs.length} 个失败/取消/中断任务（含列表未显示项）？\n\n每个任务会新建一个 queued 任务（旧任务与产物保留），由 Worker 按队列执行；最多重试 200 条。`,
      )
    )
      return
    setJobBatchBusy('retry-all')
    try {
      const res = await retryAllJobsBatch({ projectId: pid, limit: 200, confirm: true })
      app.toast(`批量重试任务：已重新入队 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : '新任务已入队；旧任务保留',
      })
      jobSel.clear()
      await refreshAfterJobBatch()
    } catch (e) {
      toastErr('批量重试任务失败', e)
    } finally {
      setJobBatchBusy(null)
    }
  }

  const doCancelSelectedJobs = async () => {
    if (!pid || demo || jobBatchBusy) return
    const ids = selectedActiveJobs.map((j) => j.id)
    if (!ids.length) {
      app.toast('所选任务中没有排队/运行中的任务', { tone: 'warn' })
      return
    }
    if (
      !window.confirm(
        `取消选中的 ${ids.length} 个排队/运行中任务？\n\n排队任务立即取消；运行中的任务会协作式取消（等待 ComfyUI 确认）；旧版与结果保留。`,
      )
    )
      return
    setJobBatchBusy('cancel-selected')
    try {
      const res = await cancelJobsBatch(ids, { confirm: true })
      app.toast(`批量取消选中任务：已取消 ${res.cancelled} 个`, {
        tone: res.errors.length ? 'warn' : 'info',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : `其中 ${res.requested} 个运行中已请求取消`,
      })
      jobSel.clear()
      await refreshAfterJobBatch()
    } catch (e) {
      toastErr('批量取消选中任务失败', e)
    } finally {
      setJobBatchBusy(null)
    }
  }

  const doRetrySelectedJobs = async () => {
    if (!pid || demo || jobBatchBusy) return
    const ids = selectedRetryableJobs.map((j) => j.id)
    if (!ids.length) {
      app.toast('所选任务中没有可重试的失败/取消/中断任务', { tone: 'warn' })
      return
    }
    if (
      !window.confirm(
        `重试选中的 ${ids.length} 个失败/取消/中断任务？\n\n每个任务会新建一个 queued 任务（旧任务与产物保留），由 Worker 按队列执行。`,
      )
    )
      return
    setJobBatchBusy('retry-selected')
    try {
      const res = await retryJobsBatch(ids, { confirm: true })
      app.toast(`批量重试选中任务：已重新入队 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : '新任务已入队；旧任务保留',
      })
      jobSel.clear()
      await refreshAfterJobBatch()
    } catch (e) {
      toastErr('批量重试选中任务失败', e)
    } finally {
      setJobBatchBusy(null)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  if (demo) {
    return (
      <div className="page finish-page">
        <div className="page-head">
          <div>
            <div className="eyebrow">
              <Icon name="clapper" size={13} /> 成片与运行中心
            </div>
            <h1 className="page-title">成片与运行中心</h1>
            <div className="page-sub">演示项目为只读演示数据；真实项目可在此生成成片/交付档，并管理运行中心（runs/jobs/队列）。</div>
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
            icon="clapper"
            title="演示项目不含真实成片/任务数据"
            description="打开真实项目体验：成片参数（字幕/模板/配乐/覆盖确认）→ 生成成片 → 交付档播放/下载 → 校验/交付 → 运行中心（runs/jobs/队列暂停恢复/ComfyUI 外部占用）。"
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
      <div className="page finish-page">
        <div className="page-head">
          <div>
            <Skeleton width={140} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={280} height={30} />
          </div>
        </div>
        <div className="finish-top">
          <Skeleton height={360} radius={12} />
          <Skeleton height={360} radius={12} />
        </div>
        <div style={{ height: 12 }} />
        <Skeleton height={280} radius={12} />
      </div>
    )
  }

  if (error || !project) {
    return (
      <div className="page">
        <ErrorCard
          title="无法加载成片与运行中心"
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

  const latestFiles = latestDelivery?.files ?? []
  const latestDeliveryId = deliveryIdOf(latestDelivery)
  const canFinish = epSegs.length > 0 || epClips.length > 0

  return (
    <div className="page finish-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="clapper" size={13} /> 成片与运行中心
            <span className="eyebrow__sep">/</span>
            {project.title}
          </div>
          <h1 className="page-title">
            成片与运行中心
            <span className="page-title__badges">
              <Badge tone="neutral">{styleLabel(DEMO_STYLES, project.style)}</Badge>
              <Badge tone="neutral">{epSegs.length} 段 · {epClips.length} 视频版本</Badge>
              {activeCount > 0 ? <Badge tone="info" dot>任务 {activeCount} 个进行中</Badge> : null}
              {comfyExternalBusy ? <Badge tone="warn">ComfyUI 外部占用</Badge> : comfyOwnBusy ? <Badge tone="info" dot>ComfyUI 本工坊运行中</Badge> : null}
              {finishAvailable === false ? <Badge tone="warn">成片接口未就绪</Badge> : null}
            </span>
          </h1>
          <div className="page-sub">
            成片参数 → 生成（1x / 1.25× / 配乐档）→ 播放/下载 → 校验闸门 → 交付；下方运行中心管理 runs/jobs、队列暂停恢复与 ComfyUI 外部占用。
          </div>
        </div>
        <div className="page-head__actions">
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            onClick={() => {
              void load()
              void loadFinish()
              void loadDeliveries()
              void refreshJobs()
              void app.refreshQueue()
            }}
          >
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate(`/p/${pid}`)}>
            项目总览
          </Button>
          <Button size="sm" variant="secondary" icon="video" onClick={() => navigate(`/p/${pid}/video`)}>
            视频与时间线
          </Button>
        </div>
      </div>

      {finishAvailable === false ? (
        <InlineNote tone="warn" className="finish-notice">
          <strong>成片接口未就绪：</strong> {finishError ?? 'GET/POST /api/projects/{pid}/finish 返回 404'}。下方「成片生成 / 交付档 / 交付」按钮会如实提示，不会伪造成功；运行中心、队列与闸门仍可用。
        </InlineNote>
      ) : null}

      <div className="finish-top">
        {/* 成片生成 */}
        <section className="card finish-card" aria-label="成片生成">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="clapper" size={15} /> 生成成片
              </h2>
              <div className="sp-card-sub">
                调 <code>POST /api/projects/{'{pid}'}/finish</code>（长超时 1800s）；输出 1x / 1.25× 等交付档；覆盖已有成片需 <code>confirm:true</code>
              </div>
            </div>
            <Badge tone={finishAvailable === false ? 'warn' : 'neutral'} size="sm">
              {finishAvailable === false ? '接口未就绪' : 'FFmpeg 本机'}
            </Badge>
          </div>

          <div className="finish-form">
            <div className="finish-form__grid">
              <Field label="集 ep" hint={`${epSegs.length} 段 · ${epClips.length} 视频版本`}>
                <Select options={epOptions} value={String(ep)} onChange={(v) => { setEp(Number(v)); setOverwriteConfirm(false); setFinishResult(null); setDeliverResult(null) }} />
              </Field>
              <Field
                label="成片模板 template"
                hint={
                  rawTemplate
                    ? 'FT-RAW 裸档：不烧字幕、不叠卡片、不使用配乐'
                    : template === 'FT-CARDS-HARDSUB'
                      ? '叠加本集「字幕与卡片」里的悬浮卡片，再出 1x/1.25x'
                      : 'Stepper 顺序锁定；卡片/字幕/配乐按下方设置'
                }
              >
                <Select options={TEMPLATE_OPTIONS} value={template} onChange={setTemplate} />
              </Field>
              <Field
                label="配乐路径 music（可选）"
                hint={rawTemplate ? 'FT-RAW 不使用配乐' : '留空 = 不配乐；可填本机音频路径，或点下方「放入配乐路径」'}
              >
                <TextInput
                  value={music}
                  onChange={(e) => setMusic(e.target.value)}
                  placeholder="如：D:\\music\\bgm.mp3（可空）"
                  spellCheck={false}
                  disabled={rawTemplate}
                />
              </Field>
            </div>
            <div className="finish-form__checks">
              <Checkbox
                checked={subtitles}
                onChange={setSubtitles}
                disabled={rawTemplate}
                label={
                  rawTemplate
                    ? '烧录字幕（FT-RAW 不烧字幕）'
                    : '烧录字幕（subtitles=true；字幕逐字/条数/空行/末条不超时校验）'
                }
              />
              <Checkbox
                checked={overwriteConfirm}
                onChange={setOverwriteConfirm}
                label={
                  <span>
                    覆盖已有成片（confirm=true）
                    {hasExistingForEp ? (
                      <>
                        {' '}
                        <Badge tone="warn" size="sm">本集已有成片</Badge>
                      </>
                    ) : null}
                  </span>
                }
                hint="不勾选时若本集已有成片，后端会返回 409 E_CONFIRM_REQUIRED；旧交付保留在 deliveries 历史"
              />
            </div>

            {epCount > 1 ? (
              <div className="finish-form__checks" style={{ flexDirection: 'row', alignItems: 'center', gap: '6px 12px', flexWrap: 'wrap' }}>
                <Checkbox
                  checked={epSel.allSelected}
                  indeterminate={epSel.someSelected && !epSel.allSelected}
                  onChange={(checked) => {
                    if (checked) epSel.selectAll()
                    else epSel.clear()
                  }}
                  label={`多选集（全选 ${epCount} 集）`}
                  ariaLabel="全选剧集"
                />
                {epOptions.map((o) => (
                  <Checkbox
                    key={o.value}
                    checked={epSel.selected.has(o.value)}
                    onChange={(checked) => epSel.toggle(o.value, checked)}
                    label={o.label}
                    ariaLabel={`选择第 ${o.value} 集`}
                  />
                ))}
              </div>
            ) : null}

            <BatchBar
              count={selectedEpNums.length}
              total={epCount}
              label="集"
              names={selectedEpNums.map((n) => `第${n}集`).join('、')}
              actions={[
                {
                  key: 'batch-finish',
                  label: `批量出成片（${selectedEpNums.length} 集）`,
                  icon: 'clapper',
                  variant: 'primary',
                  onClick: doBatchFinish,
                  loading: batchBusy === 'finish',
                  disabled: batchBusy !== null || finishBusy || deliverBusy,
                  title: '逐集顺序生成成片（模板/字幕/配乐沿用当前设置；已有成片将覆盖，旧版文件保留）',
                },
                {
                  key: 'batch-deliver',
                  label: `批量交付（${selectedEpNums.length} 集）`,
                  icon: 'download',
                  onClick: doBatchDeliver,
                  loading: batchBusy === 'deliver',
                  disabled: batchBusy !== null || deliverBusy,
                  title: '各集取最新成片生成交付包与清单；没有成片的集会失败并报告',
                },
                {
                  key: 'batch-continue',
                  label: '批量继续生产',
                  icon: 'play',
                  onClick: doBatchContinue,
                  loading: batchBusy === 'continue',
                  disabled: batchBusy !== null,
                  title: '逐集推进下一缺失阶段（资产→关键帧→视频）；每次只推进一步',
                },
              ]}
              onClear={epSel.clear}
              onSelectAll={epSel.selectAll}
              allSelected={epSel.allSelected}
              someSelected={epSel.someSelected}
              sticky={false}
              hint="批量出成片是同步长任务，逐集串行执行（每集可能 1–3 分钟以上），请保持页面打开；批量交付与批量继续生产同样逐集串行。"
            />

            <div className="finish-form__preview">
              <div className="finish-form__preview-item">
                <span className="muted">来源</span>
                <strong>{epClips.length ? `本系统逐段（${selectedClips.length}/${epSegs.length} 段已选片，${epClips.length} 版本）` : '尚无视频片段'}</strong>
              </div>
              <div className="finish-form__preview-item">
                <span className="muted">顺序</span>
                <strong>{epSegs.map((s) => s.code).join(' → ') || '—'}</strong>
              </div>
              <div className="finish-form__preview-item">
                <span className="muted">预计</span>
                <strong>成片耗时取决于段数与配乐（估算 1–3 分钟；以实际为准）</strong>
              </div>
            </div>

            {!canFinish ? (
              <InlineNote tone="warn">本集还没有视频片段：请先到「视频与时间线」生成，或回总览点「继续生产」。仍可尝试生成（后端会返回明确错误）。</InlineNote>
            ) : null}

            {finishRunError ? (
              <ErrorCard
                compact
                title={finishRunError.code === 'E_CONFIRM_REQUIRED' ? '覆盖已有成片需要确认' : '成片生成失败（未写入交付）'}
                error={{ code: finishRunError.code, message: finishRunError.message, fix: finishRunError.fix, details: finishRunError.details }}
                onRetry={() => void doFinish(true)}
                retryLabel={finishRunError.code === 'E_CONFIRM_REQUIRED' ? '带 confirm:true 重试' : '重试生成'}
              />
            ) : null}

            <div className="finish-form__actions">
              <Button variant="primary" icon="clapper" onClick={() => void doFinish()} loading={finishBusy} disabled={finishBusy || batchBusy !== null} title="调 POST /finish（长超时）；覆盖需勾选 confirm">
                {finishBusy ? '成片生成中…' : `生成成片（第 ${ep} 集）`}
              </Button>
              <Button variant="secondary" icon="shield" onClick={() => void doValidate()} loading={gateBusy === 'validate'} disabled={gateBusy !== null || batchBusy !== null}>
                校验（validate）
              </Button>
              <Button variant="secondary" icon="download" onClick={() => void doDeliver()} loading={deliverBusy} disabled={!latestDelivery || deliverBusy || batchBusy !== null} title={latestDelivery ? '基于最新成片生成交付包与清单' : '先生成成片'}>
                交付（deliver）
              </Button>
              <span className="muted">
                {batchBusy
                  ? '批量任务执行中（逐集串行），完成后自动刷新交付档'
                  : finishBusy
                    ? '长任务请稍候（最长 180s）；完成后自动刷新交付档'
                    : '覆盖确认 / 旧交付保留；不自动配乐（music 留空则仅视频+字幕）'}
              </span>
            </div>

            {finishResult ? (
              <div className="finish-result">
                <div className="finish-result__title">
                  <Icon name="checkCircle" size={15} /> 成片已生成：<span className="mono">{finishResult.delivery_id ?? '—'}</span>
                  <Badge tone="success" size="sm">{finishResult.status ?? 'done'}</Badge>
                </div>
                <div className="finish-result__meta">
                  <span>第 {finishResult.ep ?? ep} 集</span>
                  <span>· {Number(finishResult.duration_sec ?? 0).toFixed(1)}s</span>
                  <span>· 字幕 {finishResult.subtitles?.cues ?? 0} 条</span>
                  <span>· {finishResult.files?.length ?? 0} 个交付档</span>
                  {finishResult.subtitles?.srt_path ? <span>· SRT {finishResult.subtitles.srt_path}</span> : null}
                </div>
                {finishResult.report ? (
                  <details className="finish-result__raw">
                    <summary>成片报告（report）</summary>
                    <pre>{JSON.stringify(finishResult.report, null, 2)}</pre>
                  </details>
                ) : null}
              </div>
            ) : null}
            {deliverResult ? (
              <div className="finish-result">
                <div className="finish-result__title">
                  <Icon name="checkCircle" size={15} /> 交付已生成
                </div>
                <details className="finish-result__raw" open>
                  <summary>交付结果</summary>
                  <pre>{JSON.stringify(deliverResult, null, 2)}</pre>
                </details>
              </div>
            ) : null}
            {deliverError ? (
              <ErrorCard compact title="交付失败" error={{ code: deliverError.code, message: deliverError.message, fix: deliverError.fix, details: deliverError.details }} onRetry={() => void doDeliver()} retryLabel="重试交付" />
            ) : null}
          </div>
        </section>

        {/* 最新成片 / 交付档 */}
        <section className="card finish-card" aria-label="最新成片与交付档">
          <div className="sp-card-head">
            <div>
              <h2>
                <Icon name="film" size={15} /> 最新成片与交付档
                {latestDelivery ? <Badge tone="success" size="sm">第 {latestDelivery.ep ?? '?'} 集</Badge> : <Badge tone="neutral" size="sm">尚无成片</Badge>}
              </h2>
              <div className="sp-card-sub">
                {latestDelivery
                  ? `delivery ${latestDeliveryId ?? '—'} · ${fmtRelative(latestDelivery.created_at)} · ${latestDelivery.files?.length ?? 0} 个交付档`
                  : '生成成片后在此播放/下载/打开各档；文件经 /api/media 直接提供（支持 Range）'}
              </div>
            </div>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {latestDelivery ? (
                <Button
                  size="sm"
                  variant="danger"
                  icon="trash"
                  onClick={() => void doDeleteDelivery(latestDelivery)}
                  loading={deleteBusy === deliveryIdOf(latestDelivery)}
                  disabled={deleteBusy !== null}
                  title="删除当前成片与交付记录（不可恢复）"
                >
                  删除此成片
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" icon="refresh" onClick={() => { void loadFinish(); void loadDeliveries() }}>
                刷新
              </Button>
            </span>
          </div>

          {finishError && finishAvailable !== false ? (
            <InlineNote tone="warn">读取成片信息失败：{finishError}</InlineNote>
          ) : null}

          {!latestDelivery ? (
            <EmptyState
              compact
              icon="clapper"
              title={finishAvailable === false ? '成片接口未就绪' : '尚未生成成片'}
              description={
                finishAvailable === false
                  ? '成片接口未就绪（404）：请确认后端已注册 /api/projects/{pid}/finish 后刷新；成片文件与交付档仍可通过 API 生成。'
                  : '在左侧设置参数并点「生成成片」；生成后可在此播放、下载各交付档，并点「交付」导出交付包与清单。'
              }
            />
          ) : (
            <div className="finish-files">
              {latestFiles.length === 0 ? (
                <InlineNote tone="warn">成片记录存在但 files 为空：可能成片文件已被清理；可重新生成。</InlineNote>
              ) : null}
              {latestFiles.map((f) => {
                const url = finishFileUrl(f)
                return (
                  <div key={f.tier} className="finish-file">
                    <div className="finish-file__head">
                      <div className="finish-file__title">
                        <Badge tone={f.tier.includes('1.25') ? 'violet' : 'accent'} size="sm">{f.tier}</Badge>
                        <strong>{f.label ?? f.tier}</strong>
                        <span className="muted">
                          {f.width ?? '—'}×{f.height ?? '—'} · {Number(f.duration_sec ?? 0).toFixed(1)}s · {fileSize(f.size_bytes)}
                        </span>
                      </div>
                      <div className="finish-file__actions">
                        {url ? (
                          <>
                            <a className="btn btn--secondary btn--sm" href={url} target="_blank" rel="noreferrer" title="新窗口打开">
                              <Icon name="external" size={13} /> 打开
                            </a>
                            <a className="btn btn--secondary btn--sm" href={url} download={`${latestDeliveryId ?? 'delivery'}_${f.tier}.mp4`} title="下载文件">
                              <Icon name="download" size={13} /> 下载
                            </a>
                          </>
                        ) : (
                          <Badge tone="warn" size="sm">无 URL</Badge>
                        )}
                      </div>
                    </div>
                    {url ? (
                      <video src={url} controls preload="metadata" playsInline className="finish-file__player" />
                    ) : (
                      <div className="finish-file__noplay">
                        <Icon name="video" size={22} /> 文件地址缺失（rel_path/url 均不可用）
                      </div>
                    )}
                    <div className="finish-file__meta">
                      <span className="mono" title={f.sha256}>sha256 {f.sha256 ? `${f.sha256.slice(0, 16)}…` : '—'}</span>
                      {f.rel_path ? <span className="mono" title={f.rel_path}>{f.rel_path}</span> : null}
                    </div>
                  </div>
                )
              })}
              {latestDelivery.subtitles?.srt_path ? (
                <div className="finish-sub">
                  <Icon name="fileText" size={13} /> 字幕：{latestDelivery.subtitles.cues ?? 0} 条 · <code>{latestDelivery.subtitles.srt_path}</code>
                </div>
              ) : null}
              {latestDelivery.cards?.requested ? (
                <div className="finish-sub">
                  <Icon name="layers" size={13} /> 悬浮卡片：
                  {latestDelivery.cards.applied
                    ? `${latestDelivery.cards.count ?? 0} 张已叠加`
                    : '未叠加'}
                  {latestDelivery.cards.warnings?.length
                    ? `（${latestDelivery.cards.warnings.join('；')}）`
                    : ''}
                </div>
              ) : null}
              {latestDelivery.report ? (
                <details className="finish-result__raw">
                  <summary>成片报告（report）</summary>
                  <pre>{JSON.stringify(latestDelivery.report, null, 2)}</pre>
                </details>
              ) : null}
              {deliveryList.length > 0 ? (
                <details className="finish-history">
                  <summary>成片/交付历史（{deliveryList.length}）· 支持多选批量删除</summary>
                  <div className="finish-history__toolbar">
                    <Checkbox
                      checked={deliverySel.allSelected}
                      indeterminate={deliverySel.someSelected && !deliverySel.allSelected}
                      onChange={(checked) => {
                        if (checked) deliverySel.selectAll()
                        else deliverySel.clear()
                      }}
                      label={`全选成片/交付（${deliveryList.length}）`}
                    />
                    <span className="muted">勾选后可批量删除（含最新成片）；也可逐条删除</span>
                  </div>
                  <BatchBar
                    count={selectedDeliveryIds.length}
                    total={deliveryIds.length}
                    label="个成片/交付"
                    names={`${selectedDeliveryIds.slice(0, 3).map((id) => id.slice(-8)).join('、')}${selectedDeliveryIds.length > 3 ? '…' : ''}`}
                    actions={[
                      {
                        key: 'delete',
                        label: `批量删除（${selectedDeliveryIds.length}）`,
                        icon: 'trash',
                        variant: 'danger',
                        onClick: doDeleteSelectedDeliveries,
                        loading: deleteBusy === 'batch',
                        disabled: deleteBusy !== null,
                        title: '删除选中的成片视频、字幕、报告和交付记录（不可恢复）',
                      },
                    ]}
                    onClear={deliverySel.clear}
                    onSelectAll={deliverySel.selectAll}
                    allSelected={deliverySel.allSelected}
                    someSelected={deliverySel.someSelected}
                    sticky={false}
                    hint="批量删除会移除成片视频、字幕、报告和交付记录；若清单指向被删成片，清单也会移除。不可恢复。"
                  />
                  <ul>
                    {deliveryList.map((d) => {
                      const did = deliveryIdOf(d)
                      return (
                        <li key={did ?? `${d.ep ?? 'x'}-${d.created_at ?? ''}`}>
                          <Checkbox
                            checked={Boolean(did && deliverySel.selected.has(did))}
                            disabled={!did}
                            onChange={(checked) => {
                              if (did) deliverySel.toggle(did, checked)
                            }}
                            ariaLabel={`选择成片 ${did ?? ''}`}
                          />
                          <span className="mono">{did ?? '—'}</span>
                          <span>第 {d.ep ?? '?'} 集</span>
                          <span className="muted">{fmtDateTime(d.created_at)}</span>
                          <span className="muted">{d.files?.length ?? 0} 档</span>
                          <Button
                            size="sm"
                            variant="danger"
                            icon="trash"
                            onClick={() => void doDeleteDelivery(d)}
                            loading={deleteBusy === did}
                            disabled={deleteBusy !== null}
                            title="删除该成片与交付记录（不可恢复）"
                          >
                            删除
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                </details>
              ) : null}
            </div>
          )}

          {latestDeliveryId && !deliverResult ? (
            <div className="finish-deliver-bar">
              <span className="muted">
                <Icon name="shield" size={12} /> 交付 = 复制成片到 exports/ + 清单（哈希/许可/18+/AI 标识）；旧交付保留
              </span>
              <Button size="sm" variant="secondary" icon="download" onClick={() => void doDeliver()} loading={deliverBusy}>
                交付最新成片
              </Button>
            </div>
          ) : null}
        </section>
      </div>

      {/* 配乐（ACE-Step 1.5） */}
      <section className="card finish-card" aria-label="配乐生成">
        <div className="sp-card-head">
          <div>
            <h2>
              <Icon name="music" size={15} /> 配乐（ACE-Step 1.5）
            </h2>
            <div className="sp-card-sub">
              根据本集剧情片段/台词提取情绪 → 英文 tags / BPM / 时长 → 本机 8188 生成纯音乐 BGM；走工坊 jobs 队列（单卡串行、不抢外部任务）
            </div>
          </div>
          <Badge tone={activeMusicJob ? 'info' : 'neutral'} size="sm">
            {activeMusicJob ? `生成中 · ${jobProgressLabel(activeMusicJob)}` : '本机 ACE-Step'}
          </Badge>
        </div>

        <div className="finish-form">
          {musicPlanError ? <InlineNote tone="warn">读取配乐方案失败：{musicPlanError}</InlineNote> : null}
          {musicLoading ? (
            <div className="music-loading">
              <Spinner size={14} label="分析剧情/台词…" />
            </div>
          ) : null}

          {musicPlan ? (
            <>
              <div className="finish-form__preview">
                <div className="finish-form__preview-item">
                  <span className="muted">情绪</span>
                  <strong>
                    {musicPlan.dominant_mood_label ?? musicPlan.dominant_mood ?? '—'}
                    {musicPlan.dominant_mood ? ` · ${musicPlan.dominant_mood}` : ''}
                    {musicPlan.signals?.dialogue_lines != null ? ` · 台词 ${String(musicPlan.signals.dialogue_lines)} 句` : ''}
                  </strong>
                </div>
                <div className="finish-form__preview-item">
                  <span className="muted">时长</span>
                  <strong>
                    {musicPlan.duration_sec != null ? `${Number(musicPlan.duration_sec).toFixed(0)}s` : '—'}
                    {musicPlan.bpm != null ? ` · ${musicPlan.bpm} BPM` : ''}
                    {musicPlan.keyscale ? ` · ${musicPlan.keyscale}` : ''}
                  </strong>
                </div>
                <div className="finish-form__preview-item">
                  <span className="muted">提示词</span>
                  <strong className="mono">{musicPlan.tags ?? '—'}</strong>
                </div>
              </div>

              <div className="finish-form__grid">
                <Field label="模型档位" hint="turbo 默认；xl 音质更好但更慢">
                  <Select
                    options={musicPresetOptions}
                    value={musicForm.preset}
                    onChange={(v) => setMusicForm((f) => ({ ...f, preset: v }))}
                  />
                </Field>
                <Field label="BPM" hint="留空按情绪自动；30–220">
                  <TextInput
                    value={musicForm.bpm}
                    onChange={(e) => setMusicForm((f) => ({ ...f, bpm: e.target.value }))}
                    placeholder="如 72"
                    inputMode="numeric"
                  />
                </Field>
                <Field label="时长（秒）" hint="留空跟随成片时长（≥30s 更稳）">
                  <TextInput
                    value={musicForm.duration_sec}
                    onChange={(e) => setMusicForm((f) => ({ ...f, duration_sec: e.target.value }))}
                    placeholder="如 90"
                    inputMode="numeric"
                  />
                </Field>
              </div>

              <Field label="ACE-Step tags（英文，可人工覆盖）" hint="逗号分隔；纯器乐会自动补 instrumental, no vocals">
                <Textarea
                  rows={3}
                  value={musicForm.tags}
                  onChange={(e) => setMusicForm((f) => ({ ...f, tags: e.target.value }))}
                  spellCheck={false}
                />
              </Field>

              <div className="finish-form__checks">
                <Checkbox
                  checked={musicForm.instrumental}
                  onChange={(checked) =>
                    setMusicForm((f) => {
                      let tags = f.tags
                      if (!checked) {
                        tags = tags
                          .split(',')
                          .map((t) => t.trim())
                          .filter((t) => t && !/^(instrumental|instrumental only|no vocals?)$/i.test(t))
                          .join(', ')
                      } else {
                        if (!/instrumental/i.test(tags)) tags = tags.trim() ? `${tags.trim()}, instrumental` : 'instrumental'
                        if (!/no vocals?/i.test(tags)) tags = `${tags.trim()}, no vocals`
                      }
                      return { ...f, instrumental: checked, tags }
                    })
                  }
                  label="纯器乐（instrumental + no vocals，默认）"
                  hint="取消勾选可生成带人声歌曲；需自行提供歌词（lyrics 可在 API 里覆盖）"
                />
                <Field label="seed（可空）" hint="留空=按剧情稳定复现；填数字可换一版">
                  <TextInput
                    value={musicForm.seed}
                    onChange={(e) => setMusicForm((f) => ({ ...f, seed: e.target.value }))}
                    placeholder="如 123456"
                    inputMode="numeric"
                  />
                </Field>
              </div>

              {!musicForm.instrumental ? (
                <Field label="歌词 lyrics（带人声时由用户提供）" hint="留空可能生成哼唱/随机人声；[verse]/[chorus] 分段更稳">
                  <Textarea
                    rows={4}
                    value={musicForm.lyrics}
                    onChange={(e) => setMusicForm((f) => ({ ...f, lyrics: e.target.value }))}
                    placeholder="[verse]&#10;第一句&#10;[chorus]&#10;副歌"
                    spellCheck={false}
                  />
                </Field>
              ) : null}

              {musicPlan.warnings?.length ? (
                <InlineNote tone="warn">{musicPlan.warnings.join('；')}</InlineNote>
              ) : null}

              {musicPlan.rationale?.length ? (
                <details className="music-rationale">
                  <summary>为什么这样配（{musicPlan.rationale.length} 条）</summary>
                  <ul>
                    {musicPlan.rationale.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </details>
              ) : null}

              {musicPlan.standard_entry ? (
                <details className="music-rationale">
                  <summary>标准 MUSIC-... 条目（可复制到视频提示词.md / 配乐文档）</summary>
                  <pre className="music-entry">{musicPlan.standard_entry}</pre>
                </details>
              ) : null}

              {musicPlan.cue_sheet?.length ? (
                <details className="music-cues">
                  <summary>情绪块 cue_sheet（{musicPlan.cue_sheet.length} 块；当前生成整集连续 BGM）</summary>
                  <div className="music-cues__list">
                    {musicPlan.cue_sheet.map((cue, i) => (
                      <div className="music-cue" key={cue.index ?? i}>
                        <span className="mono">
                          {Number(cue.start_sec ?? 0).toFixed(1)}–{Number(cue.end_sec ?? 0).toFixed(1)}s
                        </span>
                        <Badge tone="neutral" size="sm">
                          {cue.mood ?? '—'}
                        </Badge>
                        <span>
                          {cue.music_function ?? ''}
                          {cue.why ? ` · ${cue.why}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}

              <div className="finish-form__actions">
                <Button
                  variant="primary"
                  icon="music"
                  onClick={() => void doGenerateMusic(false)}
                  loading={musicGenerating || Boolean(activeMusicJob)}
                  disabled={musicGenerating || Boolean(activeMusicJob)}
                >
                  {activeMusicJob ? '配乐生成中…' : '生成配乐（加入队列）'}
                </Button>
                <Button
                  variant="secondary"
                  icon="refresh"
                  onClick={() => void doGenerateMusic(true, true)}
                  loading={musicGenerating}
                  disabled={musicGenerating || Boolean(activeMusicJob)}
                  title="force:true + 随机 seed，保留旧版本"
                >
                  再出一版（换种子）
                </Button>
                <Button
                  variant="ghost"
                  icon="refresh"
                  onClick={refreshMusicPlan}
                  disabled={musicLoading || Boolean(activeMusicJob)}
                >
                  重新分析剧情
                </Button>
                <span className="muted">
                  {activeMusicJob
                    ? `${jobStageLabel(activeMusicJob.stage)} · ${jobProgressLabel(activeMusicJob)}`
                    : '生成后可试听，点「放入配乐路径」再生成成片'}
                </span>
              </div>

              {activeMusicJob ? (
                <div className="music-loading">
                  <Spinner
                    size={14}
                    label={`${jobStageLabel(activeMusicJob.stage)}：${jobProgressLabel(activeMusicJob)}（GPU 单卡串行）`}
                  />
                </div>
              ) : null}

              {musicGenError ? (
                <ErrorCard
                  compact
                  title="配乐提交失败"
                  error={{
                    code: musicGenError.code,
                    message: musicGenError.message,
                    fix: musicGenError.fix,
                    details: musicGenError.details,
                  }}
                  onRetry={() => void doGenerateMusic(false)}
                  retryLabel="重试提交"
                />
              ) : null}

              {latestMusicJob && latestMusicJob.status === 'failed' ? (
                <InlineNote tone="danger">最近一次配乐任务失败：{jobErrorText(latestMusicJob)}</InlineNote>
              ) : null}

              {musicPlan.note ? <InlineNote tone="info">{musicPlan.note}</InlineNote> : null}
            </>
          ) : null}
        </div>

        <div className="music-list">
          <div className="music-list__head">
            <strong>
              已生成配乐（第 {ep} 集 · {musicItems.length} 条）
            </strong>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              onClick={() => void loadMusicItems()}
              disabled={musicLoading}
            >
              刷新列表
            </Button>
          </div>
          {musicItems.length === 0 ? (
            <EmptyState
              compact
              icon="music"
              title="本集还没有配乐"
              description="点上方「生成配乐（加入队列）」；生成完成后在此试听，并一键放入成片配乐路径。"
            />
          ) : (
            musicItems.map((m, i) => {
              const url = m.url ? mediaUrl(m.url) : undefined
              const itemPath = m.rel_path || m.path || ''
              const selected = Boolean(itemPath && music === itemPath)
              return (
                <div className="music-item" key={m.id ?? m.music_id ?? i}>
                  <div className="music-item__head">
                    <Badge tone="accent" size="sm">
                      v{m.version ?? '?'}
                    </Badge>
                    <strong>{m.title ?? m.filename ?? '配乐'}</strong>
                    <span className="muted">
                      {m.bpm != null ? `${m.bpm} BPM · ` : ''}
                      {m.duration_sec != null ? `${Number(m.duration_sec).toFixed(0)}s · ` : ''}
                      {m.preset ?? ''}
                      {m.seed != null ? ` · seed ${m.seed}` : ''}
                    </span>
                    <Button
                      size="sm"
                      variant={selected ? 'primary' : 'secondary'}
                      icon="check"
                      onClick={() => useMusicItem(m)}
                      disabled={!m.path && !m.rel_path}
                    >
                      {selected ? '已在配乐路径' : '放入配乐路径'}
                    </Button>
                  </div>
                  {url ? (
                    <audio controls preload="metadata" src={url} className="music-item__player" />
                  ) : (
                    <InlineNote tone="warn">音频地址缺失（文件可能已清理）</InlineNote>
                  )}
                  <div className="music-item__tags">{m.tags}</div>
                  <div className="music-item__meta">
                    <span className="mono">{m.rel_path ?? m.path ?? '—'}</span>
                    {m.plan_url ? (
                      <a href={mediaUrl(m.plan_url)} target="_blank" rel="noreferrer">
                        方案 JSON
                      </a>
                    ) : null}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </section>

      {/* 校验与闸门 */}
      <section className="card finish-card finish-gates" aria-label="校验与闸门">
        <div className="sp-card-head">
          <div>
            <h2>
              <Icon name="shield" size={15} /> 校验与闸门
              <span className="sp-card-sub sp-card-sub--inline">{gates.length} 条 gate 记录</span>
            </h2>
            <div className="sp-card-sub">
              <code>GET /projects/{'{pid}'}/gates</code>（旧项目导入的 legacy gate + 运行期 gate）；可确认可 ack 警告（<code>POST /gates/{'{gid}'}/confirm</code>）
            </div>
          </div>
          <div className="finish-gates__actions">
            <Button size="sm" variant="secondary" icon="shield" onClick={() => void doValidate()} loading={gateBusy === 'validate'}>
              运行校验
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => void load()}>
              刷新闸门
            </Button>
          </div>
        </div>
        {gatesError ? <InlineNote tone="warn">读取闸门失败：{gatesError}</InlineNote> : null}
        {validateResult ? (
          <div className={cls('lint-box finish-validate', validateResult.ok ? 'lint-box--ok' : 'lint-box--bad')}>
            <div className="lint-box__head">
              <Icon name={validateResult.ok ? 'checkCircle' : 'alert'} size={14} />
              <strong>成片验收：{validateResult.ok ? '通过' : '未通过'}</strong>
              <Badge tone={validateResult.ok ? 'success' : 'danger'} size="sm">
                {validateResult.passed ?? 0} 通过 / {validateResult.failed ?? 0} 失败
              </Badge>
              {validateResult.delivery_id ? <span className="mono muted">{validateResult.delivery_id}</span> : null}
              <span className="muted">{fmtRelative(validateResult.checked_at)}</span>
            </div>
            {(validateResult.checks ?? []).length ? (
              <ul className="lint-list">
                {(validateResult.checks ?? []).map((c) => (
                  <li key={c.name} className={c.ok ? '' : 'lint-list__fix'}>
                    <Badge tone={c.ok ? 'success' : 'danger'} size="sm">{c.ok ? 'OK' : 'FAIL'}</Badge> <strong>{c.name}</strong>
                    <span className="muted"> · {c.detail}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {(validateResult.warnings ?? []).length ? (
              <ul className="lint-list">
                {(validateResult.warnings ?? []).map((w, i) => (
                  <li key={i}><Badge tone="warn" size="sm">WARN</Badge> {w}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {gates.length === 0 ? (
          <div className="finish-gates__empty">
            <Icon name="checkCircle" size={15} /> 暂无 gate 记录（运行校验或导入旧项目后出现；旧值保留为 legacy，不自动重判）
          </div>
        ) : (
          <div className="gate-list">
            {gates.slice(0, 20).map((g) => {
              const tone = GATE_STATUS_TONE[String(g.status).toLowerCase()] ?? 'neutral'
              const errs = g.errors ?? []
              const warns = g.warns ?? []
              const canConfirm = warns.length > 0 && !g.confirmed_at
              return (
                <div key={g.id} className={cls('gate-row', `gate-row--${tone}`)}>
                  <div className="gate-row__main">
                    <div className="gate-row__top">
                      <Badge tone={tone} size="sm">{String(g.status)}</Badge>
                      <strong className="gate-row__gate">{g.gate}</strong>
                      {g.source ? <Badge tone="neutral" size="sm">{g.source}</Badge> : null}
                      {g.level ? <Badge tone="neutral" size="sm">{g.level}</Badge> : null}
                      <span className="muted mono">{g.id.slice(-8)}</span>
                      <span className="muted">{fmtRelative(g.created_at)}</span>
                      {g.confirmed_at ? <Badge tone="success" size="sm">已确认 {g.confirmed_by ?? ''}</Badge> : null}
                    </div>
                    {errs.length ? (
                      <ul className="gate-row__issues gate-row__issues--err">
                        {errs.slice(0, 3).map((e, i) => (
                          <li key={i}><Badge tone="danger" size="sm">{e.code ?? 'ERR'}</Badge> {e.message}{e.fix ? ` → ${e.fix}` : ''}</li>
                        ))}
                      </ul>
                    ) : null}
                    {warns.length ? (
                      <ul className="gate-row__issues gate-row__issues--warn">
                        {warns.slice(0, 3).map((w, i) => (
                          <li key={i}><Badge tone="warn" size="sm">{w.code ?? 'WARN'}</Badge> {w.message}{w.fix ? ` → ${w.fix}` : ''}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  {canConfirm ? (
                    <Button size="sm" variant="secondary" icon="check" onClick={() => void doConfirmGate(g)} loading={gateBusy === g.id}>
                      确认警告
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 运行中心 */}
      <section className="card finish-card runcenter" aria-label="运行中心">
        <div className="sp-card-head">
          <div>
            <h2>
              <Icon name="server" size={15} /> 运行中心
              <span className="sp-card-sub sp-card-sub--inline">
                runs {runs.length} · jobs {jobs.length}（失败 {failedJobs.length} · 可重试 {retryableJobs.length}）
              </span>
            </h2>
            <div className="sp-card-sub">
              <code>/api/queue</code> · <code>/api/runs</code> · <code>/api/projects/{'{pid}'}/jobs</code> · 轮询 2.6s（有活动任务时）
            </div>
          </div>
          <div className="runcenter__head-actions">
            <Button size="sm" variant="ghost" icon="refresh" onClick={() => { void load(); void refreshJobs(); void app.refreshQueue() }}>
              刷新
            </Button>
          </div>
        </div>

        {/* 队列状态条 */}
        <div className={cls('queuebar', paused && 'is-paused', comfyAnyBusy && 'is-busy')}>
          <div className="queuebar__state">
            <span className={cls('queuebar__pulse', (runningJob || activeCount > 0) && 'is-running')} />
            <div>
              <div className="queuebar__title">
                {paused ? '队列已暂停' : runningJob ? `运行中：${jobStageLabel(runningJob.stage)} · ${runningJob.id.slice(-8)}` : activeCount > 0 ? `有 ${activeCount} 个任务（排队/提交中）` : '队列空闲'}
                {worker ? (
                  <Badge tone={worker.alive ? 'success' : 'danger'} size="sm">
                    Worker {worker.alive ? '运行中' : '未运行'}
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="sm">Worker 状态未知</Badge>
                )}
              </div>
              <div className="queuebar__sub">
                运行 {app.queue?.counts?.running ?? 0} · 排队 {app.queue?.counts?.queued ?? 0} · 完成 {app.queue?.counts?.succeeded ?? 0} · 失败 {app.queue?.counts?.failed ?? 0}
                {worker?.last_error ? ` · Worker 错误：${worker.last_error}` : ''}
                {worker?.current_job_id ? ` · 当前任务 ${worker.current_job_id.slice(-8)}` : ''}
              </div>
            </div>
          </div>
          <div className="queuebar__comfy">
            <span className={cls('queuebar__comfy-dot', comfyAnyBusy ? 'is-busy' : app.queue?.comfy?.online ? 'is-on' : 'is-off')} />
            <div>
              <div className="queuebar__comfy-title">
                ComfyUI {app.queue?.comfy?.online ? '在线' : app.queue?.comfy?.online === false ? '离线' : '未知'}
                {comfyExternalBusy ? (
                  <Badge tone="warn" size="sm">外部占用</Badge>
                ) : comfyOwnBusy ? (
                  <Badge tone="info" size="sm">本工坊运行中</Badge>
                ) : (
                  <Badge tone="success" size="sm">空闲</Badge>
                )}
              </div>
              <div className="queuebar__sub">
                {comfyExternalBusy
                  ? `有外部任务：运行 ${comfyExtRunning} / 排队 ${comfyExtPending}；Worker 会等待空闲，不抢占`
                  : comfyOwnBusy
                    ? `本工坊任务运行中：运行 ${comfyOwnRunning} / 排队 ${comfyOwnPending}（单卡串行，Worker 正常执行）`
                    : app.queue?.comfy?.online === false
                      ? 'ComfyUI 离线：任务安全排队等待，启动 8188 后 Worker 自动执行（不是接口坏了）'
                      : 'Worker 仅在 ComfyUI 空闲时领取队列任务（单卡串行）'}
              </div>
            </div>
          </div>
          <div className="queuebar__actions">
            <Button size="sm" variant={paused ? 'primary' : 'secondary'} icon={paused ? 'play' : 'pause'} onClick={() => void doTogglePause()} loading={queueBusy} disabled={!app.queue}>
              {paused ? '恢复队列' : '暂停队列'}
            </Button>
          </div>
        </div>

        <div className="runcenter__grid">
          {/* runs */}
          <div className="runcenter__col">
            <div className="runcenter__col-head">
              <span className="runcenter__col-title">
                <Icon name="history" size={13} /> 运行历史 runs（{runs.length}）
              </span>
              <span className="muted">最新在前</span>
            </div>
            {runs.length === 0 ? (
              <div className="runcenter__empty">暂无 run 记录（生成资产/关键帧/视频/成片后出现）</div>
            ) : (
              <ul className="run-list">
                {runs.slice(0, 12).map((r) => (
                  <li key={r.id} className={cls('run-row', `run-row--${r.status}`)}>
                    <div className="run-row__top">
                      <StatusBadge status={r.status} size="sm" />
                      <Badge tone="neutral" size="sm">{r.kind}</Badge>
                      <span className="mono run-row__id" title={r.id}>{r.id.slice(-10)}</span>
                      <span className="muted run-row__time">{fmtDateTime(r.created_at)}</span>
                    </div>
                    <div className="run-row__meta">
                      <span>任务 {String((r.summary as { jobs?: number } | undefined)?.jobs ?? '—')}</span>
                      {r.started_at ? <span>· 开始 {fmtDateTime(r.started_at)}</span> : null}
                      {r.finished_at ? <span>· 结束 {fmtDateTime(r.finished_at)}</span> : null}
                      {r.scope && Object.keys(r.scope).length ? <span>· scope {JSON.stringify(r.scope).slice(0, 60)}</span> : null}
                    </div>
                    {['queued', 'running'].includes(r.status) ? (
                      <div className="run-row__ops">
                        <Button size="sm" variant="ghost" icon="x" onClick={() => void doCancelRun(r.id)} loading={runBusy === `run-${r.id}`}>
                          取消运行
                        </Button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* jobs */}
          <div className="runcenter__col runcenter__col--jobs">
            <div className="runcenter__col-head">
              <span className="runcenter__col-title">
                <Icon name="list" size={13} /> 任务 jobs（{jobs.length}）
              </span>
              <span className="muted">失败 {failedJobs.length} · 可重试 {retryableJobs.length} · 进行中 {activeCount}</span>
            </div>
            {jobs.length > 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 7 }}>
                <Button
                  size="sm"
                  variant="danger"
                  icon="x"
                  onClick={() => void doCancelAllActiveJobs()}
                  loading={jobBatchBusy === 'cancel-all'}
                  disabled={!activeJobs.length || jobBatchBusy !== null}
                  title="取消本项目全部排队/运行中任务（需确认；只影响本项目）"
                >
                  取消全部运行中（{activeJobs.length}）
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="rotate"
                  onClick={() => void doRetryAllFailedJobs()}
                  loading={jobBatchBusy === 'retry-all'}
                  disabled={!retryableJobs.length || jobBatchBusy !== null}
                  title="重试本项目全部 failed/cancelled/interrupted 任务（需确认；每个新建 queued 任务，旧任务保留）"
                >
                  重试全部失败/取消（{retryableJobs.length}）
                </Button>
                <span className="muted" style={{ fontSize: 10.5 }}>
                  一键操作覆盖本项目全部任务；下方表格可勾选逐项批量处理
                </span>
              </div>
            ) : null}
            <BatchBar
              count={selectedJobs.length}
              total={actionableDisplayIds.length}
              label="个可操作任务"
              names={`${selectedJobs
                .slice(0, 4)
                .map((j) => `${jobStageLabel(j.stage)}·${j.id.slice(-6)}`)
                .join('、')}${selectedJobs.length > 4 ? '…' : ''}`}
              actions={[
                {
                  key: 'cancel-selected',
                  label: `批量取消选中（${selectedActiveJobs.length}）`,
                  icon: 'x',
                  variant: 'danger',
                  onClick: doCancelSelectedJobs,
                  loading: jobBatchBusy === 'cancel-selected',
                  disabled: !selectedActiveJobs.length || jobBatchBusy !== null,
                  title: '取消选中的排队/运行中任务（需确认）',
                },
                {
                  key: 'retry-selected',
                  label: `批量重试选中（${selectedRetryableJobs.length}）`,
                  icon: 'rotate',
                  onClick: doRetrySelectedJobs,
                  loading: jobBatchBusy === 'retry-selected',
                  disabled: !selectedRetryableJobs.length || jobBatchBusy !== null,
                  title: '重试选中的失败/取消/中断任务（需确认）',
                },
              ]}
              onClear={jobSel.clear}
              onSelectAll={jobSel.selectAll}
              allSelected={jobSel.allSelected}
              someSelected={jobSel.someSelected}
              sticky={false}
              hint="表格仅显示前 40 条，勾选仅对运行中/排队与失败/取消/中断任务生效；上方「取消全部运行中 / 重试全部失败/取消」覆盖本项目全部任务（含未显示项）。"
            />
            {jobs.length === 0 ? (
              <div className="runcenter__empty">暂无任务（在资产/关键帧/视频/成片页提交后出现）</div>
            ) : (
              <div className="job-table-wrap">
                <table className="job-table">
                  <thead>
                    <tr>
                      <th style={{ width: 30 }}>
                        <Checkbox
                          checked={jobSel.allSelected}
                          indeterminate={jobSel.someSelected && !jobSel.allSelected}
                          disabled={!actionableDisplayIds.length}
                          onChange={(checked) => {
                            if (checked) jobSel.selectAll()
                            else jobSel.clear()
                          }}
                          ariaLabel="全选本表可操作任务"
                        />
                      </th>
                      <th>阶段</th>
                      <th>目标</th>
                      <th>状态 / 进度</th>
                      <th>错误</th>
                      <th>创建</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayJobs.map((j) => {
                      const p = (j.params ?? {}) as Record<string, unknown>
                      const target = String(p.segment_code ?? p.asset_name ?? p.seg ?? j.target_id.slice(-8))
                      const selectable = isActiveJob(j) || isFailedJob(j)
                      return (
                        <tr key={j.id} className={cls('job-row', j.status === 'failed' && 'is-failed')}>
                          <td>
                            {selectable ? (
                              <Checkbox
                                checked={jobSel.selected.has(j.id)}
                                onChange={(checked) => jobSel.toggle(j.id, checked)}
                                ariaLabel={`选择任务 ${j.id}`}
                              />
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td>
                            <Badge tone="neutral" size="sm">{jobStageLabel(j.stage)}</Badge>
                          </td>
                          <td>
                            <div className="job-row__target" title={j.target_id}>
                              <span className="mono">{target}</span>
                              {p.role ? <span className="muted"> · {String(p.role)}</span> : null}
                            </div>
                            <div className="job-row__id mono muted" title={j.id}>{j.id.slice(-10)}</div>
                          </td>
                          <td>
                            <StatusBadge status={j.status} size="sm" label={jobProgressLabel(j)} />
                            {j.attempts && j.attempts > 1 ? <span className="muted"> · 第 {j.attempts} 次</span> : null}
                          </td>
                          <td>
                            {j.status === 'failed' || j.status === 'cancelled' || j.status === 'interrupted' ? (
                              <span className="job-row__err" title={jobErrorText(j)}>{jobErrorText(j) || '—'}</span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td className="muted job-row__time">{fmtRelative(j.created_at)}</td>
                          <td>
                            <div className="job-row__ops">
                              {['queued', 'submitting', 'running'].includes(j.status) ? (
                                <Button size="sm" variant="ghost" icon="x" onClick={() => void doCancelJob(j.id)} loading={runBusy === `job-${j.id}`}>
                                  取消
                                </Button>
                              ) : null}
                              {['failed', 'cancelled', 'interrupted'].includes(j.status) ? (
                                <Button size="sm" variant="secondary" icon="rotate" onClick={() => void doRetryJob(j.id)} loading={runBusy === `job-${j.id}`}>
                                  重试
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="runcenter__foot">
              <Icon name="info" size={12} /> 失败任务可在本表重试（新 job，旧版保留）；批量取消/重试走 <code>/api/batch/jobs/*</code>（需确认）；取消运行只影响未完成任务；Worker 在 ComfyUI 外部占用时等待，不抢占。
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
