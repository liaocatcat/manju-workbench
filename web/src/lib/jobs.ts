import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorText, isApiError, type ApiError } from '../api/client'
import { listProjectJobs } from '../api/endpoints'
import type { Job, SegmentView } from '../api/types'

/** 任务状态/进度/与段关联的通用工具（M2/M4 轮询）。 */

export const ACTIVE_JOB_STATUSES = ['queued', 'submitting', 'running']
export const FAILED_JOB_STATUSES = ['failed', 'cancelled', 'interrupted']

export function isActiveJob(job: Job): boolean {
  return ACTIVE_JOB_STATUSES.includes(job.status)
}

export function isFailedJob(job: Job): boolean {
  return FAILED_JOB_STATUSES.includes(job.status)
}

export function jobTargetId(job: Job): string {
  return String(job.target_id ?? '')
}

export function jobsForSegment(jobs: Job[], segId: string): Job[] {
  return jobs
    .filter((j) => j.target_type === 'segment' && jobTargetId(j) === segId)
    .sort((a, b) => Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? ''))
}

export function activeJobForSegment(jobs: Job[], segId: string): Job | undefined {
  return jobsForSegment(jobs, segId).find(isActiveJob)
}

export function latestJobForSegment(jobs: Job[], segId: string): Job | undefined {
  return jobsForSegment(jobs, segId)[0]
}

export interface SegmentRuntime {
  /** 展示用状态：在 seg.status 基础上叠加当前/最近任务 */
  status: string
  activeJob?: Job
  latestJob?: Job
  failed: boolean
  failedJob?: Job
  progressText?: string
}

/**
 * 把后端段状态/阶段态归一到前端展示状态：
 * - `video_ready` / `stage_states.video=ready` → `done`
 * - `stage_states.video=stale`（旧版保留、需重跑）→ `stale`
 * - `draft`/`pending` → `pending`
 */
export function normalizeSegmentStatus(seg: SegmentView): string {
  const stage = String(seg.stage_states?.video ?? '')
  const raw = String(seg.status ?? '')
  if (stage === 'stale' || raw === 'stale') return 'stale'
  if (stage === 'ready' || raw === 'video_ready' || raw === 'done' || raw === 'completed') return 'done'
  if (raw === 'failed') return 'failed'
  if (raw === 'queued' || raw === 'running' || raw === 'submitting') return raw
  return 'pending'
}

/**
 * 段状态派生：后端不落 queued/running（任务在 jobs 表），前端用 jobs 叠加：
 * 运行/排队中任务 → 进行中/排队；最近任务失败 → 失败；否则用段自身状态。
 */
export function segmentRuntime(seg: SegmentView, jobs: Job[]): SegmentRuntime {
  const active = activeJobForSegment(jobs, seg.id)
  if (active) {
    return {
      // "submitting" = worker claimed the job but ComfyUI has not accepted the
      // prompt yet; show it honestly instead of claiming it is already running.
      status: active.status === 'queued' ? 'queued' : active.status === 'submitting' ? 'submitting' : 'running',
      activeJob: active,
      latestJob: active,
      failed: false,
      progressText: jobProgressLabel(active),
    }
  }
  const latest = latestJobForSegment(jobs, seg.id)
  if (latest && (latest.status === 'failed' || latest.status === 'interrupted')) {
    return {
      status: 'failed',
      latestJob: latest,
      failed: true,
      failedJob: latest,
      progressText: latest.error_code ? `${latest.error_code}：${latest.error_message ?? ''}` : latest.error_message ?? '任务失败',
    }
  }
  return { status: normalizeSegmentStatus(seg), latestJob: latest, failed: false }
}

export function jobProgressLabel(job: Job): string {
  if (job.progress?.blocked_by_external) return '等待 ComfyUI 空闲'
  if (ACTIVE_JOB_STATUSES.includes(job.status) && job.cancel_requested_at) return '取消中…'
  if (job.status === 'queued') return '排队中'
  if (job.status === 'submitting') return '提交中'
  if (job.status === 'running') return job.progress?.polls ? `运行中（轮询 ${job.progress.polls}）` : '运行中'
  if (job.status === 'succeeded') return '完成'
  if (job.status === 'failed') return job.error_code ? `${job.error_code}` : '失败'
  if (job.status === 'cancelled') return '已取消'
  if (job.status === 'interrupted') return '已中断'
  return job.status
}

export interface UseProjectJobsResult {
  jobs: Job[]
  loading: boolean
  error: ApiError | null
  activeCount: number
  refresh: () => Promise<void>
}

/** 轮询项目任务：有 queued/running 任务时按 pollMs 刷新，空闲时也按 idlePollMs 低频刷新，才能发现由 AI 助手/其它页面启动的后台任务。 */
export function useProjectJobs(
  pid: string | null,
  opts: { pollMs?: number; idlePollMs?: number; limit?: number } = {},
): UseProjectJobsResult {
  const { pollMs = 2500, idlePollMs = 5000, limit = 150 } = opts
  const [jobs, setJobs] = useState<Job[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const timer = useRef<number | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current) window.clearTimeout(timer.current)
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!pid) return
    setLoading(true)
    try {
      const items = await listProjectJobs(pid, { limit })
      if (!mounted.current) return
      setJobs(items)
      setError(null)
    } catch (e) {
      if (!mounted.current) return
      setError(isApiError(e) ? e : ({ code: 'E_UNKNOWN', message: errorText(e) } as ApiError))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [pid, limit])

  useEffect(() => {
    setJobs([])
    void refresh()
  }, [refresh])

  const activeCount = useMemo(() => jobs.filter(isActiveJob).length, [jobs])

  useEffect(() => {
    if (!pid) return
    // Idle polling is deliberate: a job may be enqueued by the workbench AI
    // assistant, another browser tab, or a batch operation started elsewhere.
    // Without an idle refresh this page would never learn about it and the
    // generated content would only appear after a manual page reload.
    const intervalMs = activeCount > 0 ? pollMs : idlePollMs
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, intervalMs)
    return () => window.clearInterval(t)
  }, [pid, activeCount, pollMs, idlePollMs, refresh])

  useEffect(() => {
    // Coming back to a background tab should not wait for the next idle tick.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

  return { jobs, loading, error, activeCount, refresh }
}

/**
 * Refresh page content when a newly observed job is already terminal.
 *
 * Pages already reload on active → terminal transitions.  This covers jobs
 * that finished while the tab was hidden, or jobs enqueued elsewhere (for
 * example by the workbench AI assistant) that are discovered only after their
 * completion.  The first snapshot is ignored because the page content and the
 * jobs list load in parallel on mount.
 */
export function useNewFinishedJobRefresh(jobs: Job[], refresh: () => void | Promise<void>): void {
  const previousIds = useRef<Set<string> | null>(null)
  useEffect(() => {
    const currentIds = new Set(jobs.map((job) => job.id))
    const old = previousIds.current
    previousIds.current = currentIds
    if (old === null) return
    const hasNewTerminal = jobs.some((job) => !isActiveJob(job) && !old.has(job.id))
    if (hasNewTerminal) void refresh()
  }, [jobs, refresh])
}

/** 简单轮询 hook：active 为真时按 ms 调用 fn。 */
export function usePolling(fn: () => void | Promise<void>, active: boolean, ms = 2500): void {
  const ref = useRef(fn)
  ref.current = fn
  useEffect(() => {
    if (!active) return
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void ref.current()
    }, ms)
    return () => window.clearInterval(t)
  }, [active, ms])
}

export function jobStageLabel(stage?: string | null): string {
  switch (String(stage ?? '')) {
    case 'assets':
      return '资产出图'
    case 'keyframes':
      return '关键帧'
    case 'video':
      return '视频生成'
    case 'music':
      return '配乐生成'
    case 'finish':
      return '成片'
    case 'prompts':
      return '提示词'
    case 'continue':
      return '继续生产'
    default:
      return String(stage ?? '任务')
  }
}

export function jobErrorText(job: Job): string {
  if (job.error_code && job.error_message) return `${job.error_code}：${job.error_message}`
  return job.error_message || job.error_code || ''
}
