import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, apiRequest, errorText, isApiError, saveToken } from '../api/client'
import { cancelJobsBatch, retryAllJobsBatch, retryJobsBatch } from '../api/batch'
import { DEMO_MODELS, demoStatus } from '../api/demoData'
import { cancelJob, getVersion, listModels, retryJob, runDoctor } from '../api/endpoints'
import { checkHealth, type HealthCheckData } from '../api/assistant'
import {
  backupDownloadUrl,
  createBackup,
  listAssistantTasks,
  listBackups,
  rebuildIndex,
  restoreBackup,
  type AssistantTaskItem,
  type AssistantTasksResponse,
  type BackupItem,
  type RebuildIndexResponse,
  type RestoreResponse,
} from '../api/admin'
import type { Job, ModelInfo } from '../api/types'
import { useApp } from '../state/AppContext'
import { navigate } from '../lib/router'
import { cls, fmtDateTime, fmtRelative } from '../lib/format'
import { setAdultThumbBlur, useAdultThumbBlur } from '../lib/prefs'
import {
  isActiveJob,
  isFailedJob,
  jobErrorText,
  jobProgressLabel,
  jobStageLabel,
  usePolling,
} from '../lib/jobs'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  ErrorCard,
  InlineNote,
  Modal,
  ProgressBar,
  Segmented,
  Skeleton,
  StatusBadge,
  type Tone,
} from '../components/ui/ui'
import { Icon, type IconName } from '../components/ui/Icon'
import type { ThemePref } from '../lib/theme'
import {
  AssistantModelSelect,
  DEFAULT_MODEL_VALUE,
  useAssistantModels,
  modelRefLabel,
} from '../components/AssistantModelPicker'

function copyText(text: string): Promise<boolean> {
  try {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    )
  } catch {
    return Promise.resolve(false)
  }
}

function toApiError(e: unknown): ApiError {
  return isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
}

function errorDetail(err: ApiError): string {
  return `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

const TASK_STATUS_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: '待处理', tone: 'neutral' },
  claimed: { label: '已领取', tone: 'info' },
  running: { label: '运行中', tone: 'info' },
  waiting_confirm: { label: '待确认', tone: 'warn' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'neutral' },
  expired: { label: '已过期', tone: 'neutral' },
}

function taskStatusMeta(status: string): { label: string; tone: Tone } {
  return TASK_STATUS_META[status] ?? { label: status || '未知', tone: 'neutral' }
}

function taskTooltip(t: AssistantTaskItem): string {
  const parts = [
    t.id ? `id：${t.id}` : null,
    t.type ? `类型：${t.type}` : null,
    t.status ? `状态：${t.status}` : null,
    t.conversation_id ? `conversation_id：${t.conversation_id}` : null,
    t.session_id ? `session_id：${t.session_id}` : null,
    t.claimed_at ? `claimed_at：${fmtDateTime(t.claimed_at)}` : null,
    t.finished_at ? `finished_at：${fmtDateTime(t.finished_at)}` : null,
  ]
  return parts.filter(Boolean).join(' · ')
}

function countsSummary(counts: RestoreResponse['counts'] | undefined): string {
  if (!counts) return ''
  const labels: Record<string, string> = {
    projects: '项目',
    episodes: '集',
    segments: '段',
    jobs: '任务记录',
    project_files: '项目文件',
    registry_files: 'registry 文件',
  }
  return Object.entries(counts)
    .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
    .map(([k, v]) => `${labels[k] ?? k} ${v}`)
    .join(' · ')
}

export function SettingsPage(): JSX.Element {
  const app = useApp()
  const {
    themePref,
    resolvedTheme,
    setTheme,
    status,
    statusLoading,
    statusError,
    backendOnline,
    health,
    refreshStatus,
    refreshProjects,
    dshOpenUrl,
    toast,
    queue,
    refreshQueue,
  } = app

  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsDemo, setModelsDemo] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [version, setVersion] = useState<Record<string, unknown> | null>(null)
  const [doctor, setDoctor] = useState<Record<string, unknown> | null>(null)
  const [doctorError, setDoctorError] = useState<string | null>(null)
  const [doctorBusy, setDoctorBusy] = useState(false)
  const [doctorOpen, setDoctorOpen] = useState(false)
  const [selfCheck, setSelfCheck] = useState<HealthCheckData | null>(null)
  const [selfCheckError, setSelfCheckError] = useState<ApiError | null>(null)
  const [selfCheckLoading, setSelfCheckLoading] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const assistantModels = useAssistantModels({ enabled: true, toast })
  const adultThumbBlur = useAdultThumbBlur()

  // 数据与存储：备份 / 恢复 / 索引重建
  const [backups, setBackups] = useState<BackupItem[]>([])
  const [backupsLoading, setBackupsLoading] = useState(true)
  const [backupsError, setBackupsError] = useState<ApiError | null>(null)
  const [backupsTotal, setBackupsTotal] = useState(0)
  const [backupsKeep, setBackupsKeep] = useState<number | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupActionError, setBackupActionError] = useState<ApiError | null>(null)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreName, setRestoreName] = useState<string | null>(null)
  const [restoreConfirm, setRestoreConfirm] = useState(false)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoreError, setRestoreError] = useState<ApiError | null>(null)
  const [lastRestore, setLastRestore] = useState<RestoreResponse | null>(null)
  const [rebuildBusy, setRebuildBusy] = useState(false)
  const [rebuildError, setRebuildError] = useState<ApiError | null>(null)
  const [lastRebuild, setLastRebuild] = useState<RebuildIndexResponse | null>(null)

  // 助手任务（只读轮询）
  const [tasks, setTasks] = useState<AssistantTasksResponse | null>(null)
  const [tasksError, setTasksError] = useState<ApiError | null>(null)
  const [tasksLoading, setTasksLoading] = useState(true)
  const [tasksRefreshing, setTasksRefreshing] = useState(false)
  const tasksMounted = useRef(true)
  const tasksTimer = useRef<number | null>(null)

  // 队列批量操作：跨项目最近任务（GET /api/jobs?limit=200）
  const [qJobs, setQJobs] = useState<Job[]>([])
  const [qJobsLoading, setQJobsLoading] = useState(true)
  const [qJobsError, setQJobsError] = useState<ApiError | null>(null)
  const [qJobsBusy, setQJobsBusy] = useState<string | null>(null)

  useShellScope(null)

  const loadModels = useCallback(async () => {
    setModelsLoading(true)
    setModelsError(null)
    try {
      const items = await listModels()
      setModels(items)
      setModelsDemo(false)
    } catch (e) {
      setModels(DEMO_MODELS)
      setModelsDemo(true)
      setModelsError(errorText(e))
    } finally {
      setModelsLoading(false)
    }
  }, [])

  const loadVersion = useCallback(async () => {
    try {
      const v = await getVersion()
      setVersion(v as unknown as Record<string, unknown>)
    } catch {
      setVersion(null)
    }
  }, [])

  const runSelfCheck = useCallback(async () => {
    if (selfCheckLoading) return
    setSelfCheckLoading(true)
    setSelfCheckError(null)
    try {
      const res = await checkHealth()
      setSelfCheck(res)
      if (res.ok) {
        toast('DSH ↔ 工坊程序性自检通过', {
          tone: 'success',
          detail: `双向探针 ${res.dsh.probe?.latency_ms ?? '—'} ms · 未调用 AI、未创建会话`,
        })
      } else {
        toast('程序性自检发现异常', {
          tone: 'warn',
          detail: res.dsh.probe?.error || res.dsh.error || 'DSH 未连接',
        })
      }
    } catch (e) {
      setSelfCheckError(toApiError(e))
    } finally {
      setSelfCheckLoading(false)
    }
  }, [selfCheckLoading, toast])

  const loadBackups = useCallback(async () => {
    setBackupsLoading(true)
    try {
      const res = await listBackups()
      setBackups(Array.isArray(res.items) ? res.items : [])
      setBackupsTotal(Number(res.total ?? res.items?.length ?? 0))
      setBackupsKeep(typeof res.keep === 'number' ? res.keep : null)
      setBackupsError(null)
    } catch (e) {
      setBackupsError(toApiError(e))
    } finally {
      setBackupsLoading(false)
    }
  }, [])

  const loadTasks = useCallback(async () => {
    try {
      const res = await listAssistantTasks()
      if (!tasksMounted.current) return
      setTasks(res)
      setTasksError(null)
    } catch (e) {
      if (!tasksMounted.current) return
      setTasksError(toApiError(e))
    } finally {
      if (tasksMounted.current) setTasksLoading(false)
    }
  }, [])

  const refreshTasksNow = useCallback(async () => {
    setTasksRefreshing(true)
    try {
      await loadTasks()
    } finally {
      if (tasksMounted.current) setTasksRefreshing(false)
    }
  }, [loadTasks])

  /* ------------------------------------------------------ 队列批量操作数据 */
  const loadQueueJobs = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!opts.silent) setQJobsLoading(true)
    try {
      // GET /api/jobs?limit=200：跨项目最近任务（按创建时间倒序）；前端再筛出可操作项。
      const res = await apiRequest<{ items?: Job[]; total?: number }>('/jobs', {
        query: { limit: 200 },
        timeoutMs: 8000,
      })
      const items = Array.isArray(res?.items) ? res.items : []
      setQJobs(items)
      setQJobsError(null)
    } catch (e) {
      setQJobsError(toApiError(e))
    } finally {
      if (!opts.silent) setQJobsLoading(false)
    }
  }, [])

  const refreshQueueJobs = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      await Promise.all([loadQueueJobs(opts), refreshQueue()])
    },
    [loadQueueJobs, refreshQueue],
  )

  useEffect(() => {
    void loadModels()
    void loadVersion()
    void loadBackups()
    void loadQueueJobs()
  }, [loadModels, loadVersion, loadBackups, loadQueueJobs])

  // 后端从离线恢复后自动重读备份列表（打开页面时后端可能尚在启动）。
  useEffect(() => {
    if (backendOnline) void loadBackups()
  }, [backendOnline, loadBackups])

  // 后端恢复在线后重读队列任务。
  useEffect(() => {
    if (backendOnline) void loadQueueJobs({ silent: true })
  }, [backendOnline, loadQueueJobs])

  // 卸载时清理助手任务轮询 timer，避免请求与 setState 泄漏。
  useEffect(() => {
    tasksMounted.current = true
    return () => {
      tasksMounted.current = false
      if (tasksTimer.current != null) {
        window.clearTimeout(tasksTimer.current)
        tasksTimer.current = null
      }
    }
  }, [])

  const tasksLive = (tasks?.live_count ?? 0) > 0

  // 只读轮询：有活动任务 5s，没有则 8s；页面不可见时跳过，且上一次结束后才排下一次，避免请求重叠。
  useEffect(() => {
    let cancelled = false
    const tick = () => {
      if (cancelled) return
      tasksTimer.current = window.setTimeout(async () => {
        if (document.visibilityState === 'visible') await loadTasks()
        if (!cancelled) tick()
      }, tasksLive ? 5000 : 8000)
    }
    void loadTasks().finally(() => {
      if (!cancelled) tick()
    })
    return () => {
      cancelled = true
      if (tasksTimer.current != null) {
        window.clearTimeout(tasksTimer.current)
        tasksTimer.current = null
      }
    }
  }, [loadTasks, tasksLive])

  const openRestore = () => {
    setRestoreName(null)
    setRestoreConfirm(false)
    setRestoreError(null)
    setRestoreOpen(true)
    void loadBackups()
  }

  // Modal 的 effect 依赖 onClose，保持函数引用稳定，避免每次渲染都重跑焦点逻辑。
  const closeRestore = useCallback(() => {
    if (restoreBusy) return
    setRestoreOpen(false)
    setRestoreName(null)
    setRestoreConfirm(false)
    setRestoreError(null)
  }, [restoreBusy])

  const doBackup = async () => {
    setBackupBusy(true)
    setBackupActionError(null)
    try {
      const res = await createBackup()
      toast(`备份完成：${res.name}`, {
        tone: 'success',
        detail: `${fmtBytes(res.size_bytes)} · ${fmtDateTime(res.created_at)} · ${
          Array.isArray(res.entries) ? res.entries.length : 0
        } 个条目${res.path ? ` · ${res.path}` : ''}`,
      })
      await loadBackups()
    } catch (e) {
      const err = toApiError(e)
      setBackupActionError(err)
      toast('备份失败', { tone: 'danger', detail: errorDetail(err) })
    } finally {
      setBackupBusy(false)
    }
  }

  const doRestore = async () => {
    if (!restoreName || !restoreConfirm || restoreBusy) return
    setRestoreBusy(true)
    setRestoreError(null)
    try {
      const res = await restoreBackup(restoreName)
      setLastRestore(res)
      setRestoreOpen(false)
      setRestoreName(null)
      setRestoreConfirm(false)
      const counts = countsSummary(res.counts)
      toast('恢复完成，请刷新页面', {
        tone: 'success',
        detail: `已恢复 ${res.restored}；安全备份 ${res.safety_backup}${counts ? `；${counts}` : ''}`,
      })
      await Promise.all([refreshStatus(), refreshProjects(), loadBackups()])
    } catch (e) {
      const err = toApiError(e)
      setRestoreError(err)
      if (err.code === 'E_CONFIRM_REQUIRED') {
        toast('恢复需要确认', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}；请勾选确认后重试`,
        })
      } else if (err.code === 'E_BUSY') {
        toast('当前有活跃任务，暂不能恢复', {
          tone: 'warn',
          detail: `${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
        })
      } else {
        toast('恢复失败', { tone: 'danger', detail: errorDetail(err) })
      }
    } finally {
      setRestoreBusy(false)
    }
  }

  const doRebuild = async () => {
    setRebuildBusy(true)
    setRebuildError(null)
    try {
      const res = await rebuildIndex()
      setLastRebuild(res)
      toast('模型索引重建完成', {
        tone: 'success',
        detail: `写入 ${res.written ? '是' : '否'} · 变更 ${res.changed} 项 · 共 ${res.items} 项 · 缺失 ${res.missing_count} · 目录外 ${res.extra_count}`,
      })
      await Promise.all([loadModels(), loadVersion(), refreshStatus()])
    } catch (e) {
      const err = toApiError(e)
      setRebuildError(err)
      toast('重建索引失败', { tone: 'danger', detail: errorDetail(err) })
    } finally {
      setRebuildBusy(false)
    }
  }

  const toggleAdultThumbBlur = (value: boolean) => {
    setAdultThumbBlur(value)
    toast(value ? '18+ 项目封面已设为默认模糊' : '18+ 项目封面已设为直接显示', {
      tone: 'info',
      detail: '项目列表等封面缩略图立即生效；设置保存在本机浏览器，可随时切换。',
    })
  }

  const clearLegacyToken = () => {
    saveToken('')
    try {
      window.localStorage.removeItem('manju.token')
    } catch {
      /* ignore */
    }
    toast('已清除旧 token 残留', { tone: 'info', detail: '本地免鉴权，无需 token；后续请求不再附带旧 X-Manju-Token' })
  }

  const doDoctor = async () => {
    setDoctorOpen(true)
    setDoctorBusy(true)
    setDoctorError(null)
    try {
      const res = await runDoctor()
      setDoctor(res)
      toast('体检完成', { tone: 'success', detail: '结果见下方「缺件与体检」' })
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setDoctor(null)
      setDoctorError(`${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`)
      toast('体检失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setDoctorBusy(false)
    }
  }

  const copy = async (text: string, key: string) => {
    const ok = await copyText(text)
    setCopied(ok ? key : null)
    toast(ok ? '已复制' : '复制失败（请手动选择复制）', { tone: ok ? 'success' : 'warn', detail: text })
    if (ok) window.setTimeout(() => setCopied(null), 1800)
  }

  const missingModels = models.filter((m) => m.status === 'missing' || m.available === false)
  const availableModels = models.filter((m) => m.status !== 'missing' && m.available !== false)
  const statusData = status
  const worker = queue?.worker
  const comfyQ = queue?.comfy?.queue
  const comfyBusy = Boolean(comfyQ?.busy)
  const ownJobId = worker?.current_job_id ?? null
  const comfyOwnBusy = queue?.comfy?.own_busy ?? (comfyBusy && Boolean(ownJobId))
  const comfyExternalBusy = queue?.comfy?.external_busy ?? (comfyBusy && !comfyOwnBusy)
  // /api/queue 每 6s 轮询 ComfyUI 在线状态；/api/status 只在进入页面时取一次，优先用较新的队列探测值。
  const comfyOnline = queue?.comfy?.online ?? statusData?.comfy?.online
  const disk = statusData?.disk
  const diskPct = disk?.total_gb ? Math.round(((disk.total_gb - (disk.free_gb ?? 0)) / disk.total_gb) * 100) : 0

  const assistantCatalog = assistantModels.catalog
  const assistantDshConnected = assistantCatalog?.dsh?.connected ?? false
  const assistantModelEmpty = (assistantCatalog?.models?.length ?? 0) === 0
  const assistantSelected = assistantCatalog?.selected_model ?? null
  const assistantEffective = assistantSelected ?? assistantCatalog?.default_model ?? null

  /* ------------------------------------------------------ 队列批量操作 */
  const activeQJobs = useMemo(() => qJobs.filter(isActiveJob), [qJobs])
  const retryableQJobs = useMemo(() => qJobs.filter(isFailedJob), [qJobs])
  const actionableQJobs = useMemo(() => [...activeQJobs, ...retryableQJobs], [activeQJobs, retryableQJobs])
  const qJobIds = useMemo(() => actionableQJobs.map((j) => j.id), [actionableQJobs])
  const qSel = useBatchSelection(qJobIds)
  const selectedQJobs = useMemo(() => actionableQJobs.filter((j) => qSel.selected.has(j.id)), [actionableQJobs, qSel.selected])
  const selectedActiveQJobs = useMemo(() => selectedQJobs.filter(isActiveJob), [selectedQJobs])
  const selectedRetryableQJobs = useMemo(() => selectedQJobs.filter(isFailedJob), [selectedQJobs])

  // 有活跃任务时 3s 轮询（页面不可见时跳过）；无活跃任务不轮询。
  usePolling(() => loadQueueJobs({ silent: true }), activeQJobs.length > 0, 3000)

  const projectTitle = (pid?: string | null): string => {
    if (!pid) return '—'
    return app.projects.find((p) => p.id === pid)?.title ?? pid
  }

  const qJobTarget = (j: Job): string => {
    const p = (j.params ?? {}) as Record<string, unknown>
    return String(p.segment_code ?? p.asset_name ?? p.seg ?? j.target_id.slice(-8))
  }

  const doCancelAllQueueJobs = async () => {
    if (qJobsBusy) return
    if (!activeQJobs.length) {
      toast('当前没有排队/运行中任务', { tone: 'info' })
      return
    }
    if (
      !window.confirm(
        `确认取消全部排队/运行中任务（跨所有项目；当前列表 ${activeQJobs.length} 个）？\n\n排队任务立即取消；运行中的任务会协作式取消（等待 ComfyUI 确认）；旧版与结果保留。`,
      )
    )
      return
    setQJobsBusy('cancel-all')
    try {
      // 后端 /api/batch/jobs/cancel 支持 {all:true, confirm:true}：平台级取消全部活跃任务（不依赖列表分页）。
      const res = await cancelJobsBatch([], { all: true, confirm: true })
      toast(`批量取消任务：已取消 ${res.cancelled} 个`, {
        tone: res.errors.length ? 'warn' : 'info',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : `其中 ${res.requested} 个运行中已请求取消；旧版保留`,
      })
      qSel.clear()
      await refreshQueueJobs()
    } catch (e) {
      toast('批量取消任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const doRetryAllQueueJobs = async () => {
    if (qJobsBusy) return
    if (!retryableQJobs.length) {
      toast('当前没有可重试的失败/取消/中断任务', { tone: 'info' })
      return
    }
    if (
      !window.confirm(
        `确认重试全部失败/取消/中断任务（跨所有项目，最多 200 条；当前列表 ${retryableQJobs.length} 个）？\n\n每个任务会新建一个 queued 任务（旧任务与产物保留），由 Worker 按队列执行。`,
      )
    )
      return
    setQJobsBusy('retry-all')
    try {
      // 后端 /api/batch/jobs/retry 支持 {all:true, limit, confirm:true}：平台级重试全部可重试任务。
      const res = await retryAllJobsBatch({ limit: 200, confirm: true })
      toast(`批量重试任务：已重新入队 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : '新任务已入队；旧任务保留',
      })
      qSel.clear()
      await refreshQueueJobs()
    } catch (e) {
      toast('批量重试任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const doCancelSelectedQueueJobs = async () => {
    if (qJobsBusy) return
    const ids = selectedActiveQJobs.map((j) => j.id)
    if (!ids.length) {
      toast('所选任务中没有排队/运行中的任务', { tone: 'warn' })
      return
    }
    if (
      !window.confirm(
        `取消选中的 ${ids.length} 个排队/运行中任务？\n\n排队任务立即取消；运行中的任务会协作式取消（等待 ComfyUI 确认）；旧版与结果保留。`,
      )
    )
      return
    setQJobsBusy('cancel-selected')
    try {
      const res = await cancelJobsBatch(ids, { confirm: true })
      toast(`批量取消选中任务：已取消 ${res.cancelled} 个`, {
        tone: res.errors.length ? 'warn' : 'info',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : `其中 ${res.requested} 个运行中已请求取消`,
      })
      qSel.clear()
      await refreshQueueJobs()
    } catch (e) {
      toast('批量取消选中任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const doRetrySelectedQueueJobs = async () => {
    if (qJobsBusy) return
    const ids = selectedRetryableQJobs.map((j) => j.id)
    if (!ids.length) {
      toast('所选任务中没有可重试的失败/取消/中断任务', { tone: 'warn' })
      return
    }
    if (
      !window.confirm(
        `重试选中的 ${ids.length} 个失败/取消/中断任务？\n\n每个任务会新建一个 queued 任务（旧任务与产物保留），由 Worker 按队列执行。`,
      )
    )
      return
    setQJobsBusy('retry-selected')
    try {
      const res = await retryJobsBatch(ids, { confirm: true })
      toast(`批量重试选中任务：已重新入队 ${res.retried} 个`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: res.errors.length
          ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}`
          : '新任务已入队；旧任务保留',
      })
      qSel.clear()
      await refreshQueueJobs()
    } catch (e) {
      toast('批量重试选中任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const doCancelQueueJob = async (j: Job) => {
    if (qJobsBusy) return
    setQJobsBusy(`job-${j.id}`)
    try {
      await cancelJob(j.id)
      toast('已请求取消任务', { tone: 'info', detail: `${j.id.slice(-8)} · 旧版保留` })
      await refreshQueueJobs()
    } catch (e) {
      toast('取消任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const doRetryQueueJob = async (j: Job) => {
    if (qJobsBusy) return
    setQJobsBusy(`job-${j.id}`)
    try {
      await retryJob(j.id)
      toast('已重试任务', { tone: 'success', detail: `${j.id.slice(-8)} · 已重新入队` })
      await refreshQueueJobs()
    } catch (e) {
      toast('重试任务失败', { tone: 'danger', detail: errorDetail(toApiError(e)) })
    } finally {
      setQJobsBusy(null)
    }
  }

  const lightRow = (icon: IconName, label: string, state: 'on' | 'off' | 'warn' | 'unknown', value: string, hint?: string): JSX.Element => (
    <div className="conn-row">
      <span className={cls('conn-row__dot', `conn-row__dot--${state}`)} />
      <span className="conn-row__icon">
        <Icon name={icon} size={16} />
      </span>
      <div className="conn-row__body">
        <div className="conn-row__label">{label}</div>
        <div className="conn-row__value">{value}</div>
        {hint ? <div className="conn-row__hint">{hint}</div> : null}
      </div>
      <Badge tone={state === 'on' ? 'success' : state === 'warn' ? 'warn' : state === 'off' ? 'danger' : 'neutral'} size="sm">
        {state === 'on' ? '在线' : state === 'warn' ? '需处理' : state === 'off' ? '离线' : '未知'}
      </Badge>
    </div>
  )

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="settings" size={13} /> 设置 / 智能体
          </div>
          <h1 className="page-title">设置</h1>
          <div className="page-sub">连接状态 · 免鉴权说明 · 主题与缩略图 · 缺件体检 · 智能体与助手任务 · 数据与存储（本机单用户）</div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => { void refreshStatus(); void loadBackups(); void refreshTasksNow(); void refreshQueueJobs() }} disabled={statusLoading}>
            刷新状态
          </Button>
          <Button size="sm" variant="secondary" icon="home" onClick={() => navigate('/')}>
            项目列表
          </Button>
        </div>
      </div>

      <div className="settings-grid">
        {/* 连接与状态 */}
        <section className="card settings-card settings-card--wide">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="wifi" size={16} /> 连接与状态
              </h2>
              <div className="settings-card__sub">
                数据来自 <code>/api/health</code>、<code>/api/version</code>、<code>/api/status</code>；后端仅绑 127.0.0.1:8780
              </div>
            </div>
            <div className="settings-card__badges">
              {statusLoading ? (
                <Badge tone="info" size="sm">
                  <Icon name="loader" size={11} className="spin" /> 检测中
                </Badge>
              ) : backendOnline ? (
                <Badge tone="success" size="sm" dot>
                  后端在线
                </Badge>
              ) : (
                <Badge tone="danger" size="sm" dot>
                  后端离线
                </Badge>
              )}
              {health?.version ? <Badge tone="neutral" size="sm">API v{String(health.version)}</Badge> : null}
              <Button
                size="sm"
                variant="secondary"
                icon="shield"
                onClick={() => void runSelfCheck()}
                loading={selfCheckLoading}
                disabled={!backendOnline || selfCheckLoading}
                title="只做心跳 + 收件箱双向探针：不调用 AI、不发起对话、不创建会话历史"
              >
                程序性自检
              </Button>
            </div>
          </div>

          {!backendOnline && !statusLoading ? (
            <div className="settings-offline">
              <ErrorCard
                compact
                title="无法连接到漫剧工坊后端"
                error={{
                  code: statusError?.code ?? 'E_NETWORK',
                  message: statusError?.message ?? '127.0.0.1:8780 未响应',
                  fix: '在项目根目录启动后端：pwsh -File .\\scripts\\start.ps1（或 .venv\\Scripts\\python -m app.main）',
                }}
                onRetry={() => { void refreshStatus(); void refreshProjects(); void refreshQueue() }}
                retryLabel="重试连接"
              />
              <div className="settings-cmd">
                <div className="settings-cmd__label">启动后端（在 漫剧工坊/ 目录）</div>
                <div className="settings-cmd__row">
                  <code>pwsh -File .\scripts\start.ps1</code>
                  <Button size="sm" variant="ghost" icon={copied === 'start' ? 'check' : 'copy'} onClick={() => void copy('pwsh -File .\\scripts\\start.ps1', 'start')}>
                    复制
                  </Button>
                </div>
                <div className="settings-cmd__hint">离线时页面自动降级为演示数据并明确标注；写操作不会伪造成功。</div>
              </div>
            </div>
          ) : null}

          {backendOnline && statusError ? (
            <InlineNote tone="warn" className="settings-note">
              <strong>/api/status 请求失败（{statusError.code}）</strong>：{statusError.message}
              {statusError.fix ? ` · ${statusError.fix}` : ''}。本地免鉴权模式下不应出现鉴权失败，请检查后端版本/日志。
            </InlineNote>
          ) : null}

          <div className="conn-grid">
            {lightRow(
              'server',
              '工坊后端 FastAPI',
              backendOnline ? (statusError ? 'warn' : 'on') : 'off',
              backendOnline ? `http://127.0.0.1:8780 · v${String(statusData?.app_version ?? health?.version ?? '—')}` : '127.0.0.1:8780 未响应',
              statusData?.home ? `home：${statusData.home}` : '启动后显示 home / projects / registry 路径',
            )}
            {lightRow(
              'cpu',
              'ComfyUI 8188',
              comfyOnline ? (comfyExternalBusy ? 'warn' : 'on') : !backendOnline || statusError ? 'unknown' : 'off',
              comfyOnline
                ? `${queue?.comfy?.url ?? statusData?.comfy?.url ?? 'http://127.0.0.1:8188'} · ${String((statusData?.comfy?.detail as { version?: string } | undefined)?.version ?? (queue?.comfy?.detail as { version?: string } | undefined)?.version ?? '版本未知')}`
                : statusData?.comfy?.url ?? queue?.comfy?.url ?? 'http://127.0.0.1:8188',
              comfyOnline
                ? comfyBusy
                  ? comfyOwnBusy
                    ? `本工坊任务运行中：运行 ${comfyQ?.running_count ?? 0} / 排队 ${comfyQ?.pending_count ?? 0}（单卡串行，Worker 正常执行）`
                    : `队列有外部任务：运行 ${comfyQ?.running_count ?? 0} / 排队 ${comfyQ?.pending_count ?? 0}；Worker 会等待空闲，不抢占`
                  : `设备：${(((statusData?.comfy?.detail ?? queue?.comfy?.detail) as { devices?: string[] } | undefined)?.devices ?? []).join('、') || '—'}`
                : 'ComfyUI 离线：任务会排队等待，启动 8188 后 Worker 自动执行（不是生成接口坏了）',
            )}
            {lightRow(
              'zap',
              '任务队列 / Worker',
              queue ? (worker?.alive ? (worker.paused ? 'warn' : 'on') : 'warn') : !backendOnline ? 'unknown' : 'off',
              queue
                ? `Worker ${worker?.alive ? '运行中' : '未运行'}${worker?.paused ? '（已暂停）' : ''} · 运行 ${queue.counts?.running ?? 0} / 排队 ${queue.counts?.queued ?? 0} / 失败 ${queue.counts?.failed ?? 0}`
                : '队列信息不可用',
              worker?.current_job_id
                ? `当前任务：${worker.current_job_id}`
                : worker?.last_error
                  ? `Worker 错误：${worker.last_error}`
                  : worker?.idle_free?.enabled
                    ? `单卡串行；ComfyUI 空闲 ${worker.idle_free.grace_seconds ?? 60}s 后自动清显存，每 ${worker.idle_free.interval_seconds ?? 300}s 重试；已调用 ${worker.idle_free.count ?? 0} 次`
                    : '单卡串行；自动清显存已关闭（COMFY_IDLE_FREE=0）；可在运行中心暂停/恢复',
            )}
            {lightRow(
              'sparkles',
              'DSH 智能体',
              statusData?.dsh?.connected ? 'on' : !backendOnline || statusError ? 'unknown' : 'off',
              statusData?.dsh?.connected ? `已配置：${statusData.dsh.url ?? '—'}` : '未连接 / 未配置',
              'AI 助手已接入；模型切换与助手任务见下方「DSH 智能体」',
            )}
          </div>

          {selfCheckError ? (
            <InlineNote tone="danger" className="settings-note">
              <strong>程序性自检请求失败（{selfCheckError.code}）：</strong>
              {selfCheckError.message}
              {selfCheckError.fix ? ` · ${selfCheckError.fix}` : ''}
            </InlineNote>
          ) : null}
          {selfCheck ? (
            <InlineNote tone={selfCheck.ok ? 'success' : 'warn'} className="settings-note">
              <strong>{selfCheck.ok ? 'DSH ↔ 工坊程序性自检通过' : '程序性自检发现异常'}</strong>
              {' · '}工坊 {selfCheck.workbench?.ok ? '在线' : '异常'}
              {selfCheck.workbench?.version ? ` v${selfCheck.workbench.version}` : ''}
              {' · '}心跳{' '}
              {selfCheck.dsh?.connected
                ? selfCheck.dsh.age_seconds != null
                  ? `${selfCheck.dsh.age_seconds}s`
                  : '正常'
                : '未连接'}
              {' · '}双向探针{' '}
              {selfCheck.dsh?.probe?.ok
                ? `通过（${selfCheck.dsh.probe.latency_ms ?? '—'} ms）`
                : `失败${selfCheck.dsh?.probe?.error ? `：${selfCheck.dsh.probe.error}` : ''}`}
              {' · '}未调用 AI、未创建会话/对话历史
            </InlineNote>
          ) : null}

          <div className="settings-kv-grid">
            <div className="settings-kv">
              <span className="settings-kv__label">应用版本</span>
              <span className="settings-kv__value">{String(statusData?.app_version ?? version?.app_version ?? '—')}</span>
            </div>
            <div className="settings-kv">
              <span className="settings-kv__label">规则版本</span>
              <span className="settings-kv__value">{String(statusData?.rules_version ?? version?.rules_version ?? '—')}</span>
            </div>
            <div className="settings-kv">
              <span className="settings-kv__label">registry 版本</span>
              <span className="settings-kv__value">{String(statusData?.registry_version ?? version?.registry_version ?? '—')}</span>
            </div>
            <div className="settings-kv">
              <span className="settings-kv__label">web/dist 已构建</span>
              <span className="settings-kv__value">{statusData ? (statusData.web_dist_exists ? '是（FastAPI 托管）' : '否（先 npm run build）') : '—'}</span>
            </div>
            <div className="settings-kv">
              <span className="settings-kv__label">磁盘</span>
              <span className="settings-kv__value">
                {disk ? `剩余 ${disk.free_gb ?? '—'} GB / 共 ${disk.total_gb ?? '—'} GB` : '—'}
              </span>
            </div>
            <div className="settings-kv">
              <span className="settings-kv__label">projects 目录</span>
              <span className="settings-kv__value mono">{statusData?.projects_dir ?? 'projects/'}</span>
            </div>
          </div>
          {disk ? (
            <div className="settings-disk">
              <ProgressBar value={diskPct} height={6} tone={diskPct > 88 ? 'danger' : diskPct > 75 ? 'warn' : 'accent'} label="磁盘占用" />
              <span className="muted">已用约 {diskPct}% · 备份与恢复见下方「数据与存储」</span>
            </div>
          ) : null}

          {!backendOnline ? (
            <details className="settings-demo-status">
              <summary>查看离线示例状态（演示用，非真实）</summary>
              <div className="settings-demo-status__body">
                {(() => {
                  const d = demoStatus()
                  return (
                    <>
                      <span><Badge tone="violet" size="sm">演示</Badge> ComfyUI {d.comfy?.online ? '在线' : '离线'} · {String((d.comfy?.detail as { version?: string })?.version ?? '')}</span>
                      <span><Badge tone="violet" size="sm">演示</Badge> DSH {d.dsh?.connected ? '已配置' : '未配置'} · {d.dsh?.url}</span>
                      <span><Badge tone="violet" size="sm">演示</Badge> 磁盘剩余 {d.disk?.free_gb} GB / {d.disk?.total_gb} GB</span>
                    </>
                  )
                })()}
              </div>
            </details>
          ) : null}
        </section>

        {/* 队列批量操作 */}
        <section className="card settings-card settings-card--wide" aria-label="队列批量操作">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="list" size={16} /> 队列批量操作
              </h2>
              <div className="settings-card__sub">
                跨所有项目查看最近 200 条任务（<code>GET /api/jobs?limit=200</code>）：勾选后可批量取消排队/运行中任务或批量重试失败任务；也可一键取消全部运行中/排队、重试全部失败（<code>/api/batch/jobs/cancel</code>、<code>/api/batch/jobs/retry</code>，均需确认）。
              </div>
            </div>
            <div className="settings-card__badges">
              <Badge tone={activeQJobs.length ? 'info' : 'neutral'} size="sm" dot={activeQJobs.length > 0}>
                运行/排队 {activeQJobs.length}
              </Badge>
              <Badge tone={retryableQJobs.length ? 'warn' : 'neutral'} size="sm">
                失败可重试 {retryableQJobs.length}
              </Badge>
              <Button
                size="sm"
                variant="ghost"
                icon="refresh"
                onClick={() => void refreshQueueJobs()}
                loading={qJobsLoading}
                disabled={qJobsBusy !== null}
              >
                刷新任务
              </Button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Button
              size="sm"
              variant="danger"
              icon="x"
              onClick={() => void doCancelAllQueueJobs()}
              loading={qJobsBusy === 'cancel-all'}
              disabled={!activeQJobs.length || qJobsBusy !== null}
              title="平台级取消全部排队/运行中任务（跨所有项目，需确认）"
            >
              取消全部运行中与排队（{activeQJobs.length}）
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="rotate"
              onClick={() => void doRetryAllQueueJobs()}
              loading={qJobsBusy === 'retry-all'}
              disabled={!retryableQJobs.length || qJobsBusy !== null}
              title="平台级重试全部失败/取消/中断任务（跨所有项目，最多 200 条，需确认）"
            >
              重试全部失败/取消（{retryableQJobs.length}）
            </Button>
            <Checkbox
              checked={qSel.allSelected}
              indeterminate={qSel.someSelected && !qSel.allSelected}
              disabled={!actionableQJobs.length}
              onChange={(checked) => {
                if (checked) qSel.selectAll()
                else qSel.clear()
              }}
              label={`全选可操作任务（${actionableQJobs.length}）`}
              ariaLabel="全选可操作任务"
            />
            <span className="muted" style={{ fontSize: 10.5 }}>
              仅显示运行中/排队与失败/取消/中断任务（最近 200 条内）
            </span>
          </div>

          <BatchBar
            count={selectedQJobs.length}
            total={actionableQJobs.length}
            label="个可操作任务"
            names={`${selectedQJobs
              .slice(0, 4)
              .map((j) => `${jobStageLabel(j.stage)}·${j.id.slice(-6)}`)
              .join('、')}${selectedQJobs.length > 4 ? '…' : ''}`}
            actions={[
              {
                key: 'cancel-selected',
                label: `批量取消选中（${selectedActiveQJobs.length}）`,
                icon: 'x',
                variant: 'danger',
                onClick: doCancelSelectedQueueJobs,
                loading: qJobsBusy === 'cancel-selected',
                disabled: !selectedActiveQJobs.length || qJobsBusy !== null,
                title: '取消选中的排队/运行中任务（需确认）',
              },
              {
                key: 'retry-selected',
                label: `批量重试选中（${selectedRetryableQJobs.length}）`,
                icon: 'rotate',
                onClick: doRetrySelectedQueueJobs,
                loading: qJobsBusy === 'retry-selected',
                disabled: !selectedRetryableQJobs.length || qJobsBusy !== null,
                title: '重试选中的失败/取消/中断任务（需确认）',
              },
            ]}
            onClear={qSel.clear}
            onSelectAll={qSel.selectAll}
            allSelected={qSel.allSelected}
            someSelected={qSel.someSelected}
            sticky={false}
            hint="取消运行中任务为协作式（等待 ComfyUI 确认）；重试会新建 queued 任务，旧任务与产物保留。"
          />

          {qJobsError ? (
            <InlineNote tone="warn">
              读取任务列表失败：{qJobsError.code}：{qJobsError.message}
            </InlineNote>
          ) : null}
          {qJobsLoading && qJobs.length === 0 ? (
            <div className="settings-skel">
              <Skeleton height={32} />
              <Skeleton height={32} />
              <Skeleton height={32} />
            </div>
          ) : actionableQJobs.length === 0 ? (
            <div className="models-empty">
              <Icon name="checkCircle" size={15} /> 当前没有运行中/排队或失败可重试的任务
            </div>
          ) : (
            <div className="job-table-wrap">
              <table className="job-table">
                <thead>
                  <tr>
                    <th style={{ width: 30 }}>
                      <Checkbox
                        checked={qSel.allSelected}
                        indeterminate={qSel.someSelected && !qSel.allSelected}
                        disabled={!actionableQJobs.length}
                        onChange={(checked) => {
                          if (checked) qSel.selectAll()
                          else qSel.clear()
                        }}
                        ariaLabel="全选可操作任务"
                      />
                    </th>
                    <th>状态</th>
                    <th>阶段</th>
                    <th>项目 / 目标</th>
                    <th>错误</th>
                    <th>创建</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {actionableQJobs.map((j) => (
                    <tr key={j.id} className={cls('job-row', j.status === 'failed' && 'is-failed')}>
                      <td>
                        <Checkbox
                          checked={qSel.selected.has(j.id)}
                          onChange={(checked) => qSel.toggle(j.id, checked)}
                          ariaLabel={`选择任务 ${j.id}`}
                        />
                      </td>
                      <td>
                        <StatusBadge status={j.status} size="sm" label={jobProgressLabel(j)} />
                      </td>
                      <td>
                        <Badge tone="neutral" size="sm">{jobStageLabel(j.stage)}</Badge>
                      </td>
                      <td>
                        <div className="job-row__target" title={`${projectTitle(j.project_id)} · ${j.target_id}`}>
                          <span className="mono">{qJobTarget(j)}</span>
                        </div>
                        <div className="job-row__id mono muted" title={j.project_id}>
                          {projectTitle(j.project_id)} · {j.id.slice(-10)}
                        </div>
                      </td>
                      <td>
                        {isFailedJob(j) ? (
                          <span className="job-row__err" title={jobErrorText(j)}>{jobErrorText(j) || '—'}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="muted job-row__time">{fmtRelative(j.created_at)}</td>
                      <td>
                        <div className="job-row__ops">
                          {isActiveJob(j) ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              icon="x"
                              onClick={() => void doCancelQueueJob(j)}
                              loading={qJobsBusy === `job-${j.id}`}
                              disabled={qJobsBusy !== null && qJobsBusy !== `job-${j.id}`}
                            >
                              取消
                            </Button>
                          ) : null}
                          {isFailedJob(j) ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              icon="rotate"
                              onClick={() => void doRetryQueueJob(j)}
                              loading={qJobsBusy === `job-${j.id}`}
                              disabled={qJobsBusy !== null && qJobsBusy !== `job-${j.id}`}
                            >
                              重试
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="models-note">
            <Icon name="info" size={12} /> 「取消全部 / 重试全部」由后端按状态批量处理（平台级、不受列表分页限制）；单条操作与选中批量操作走同一批接口；有活跃任务时每 3s 自动刷新（页面不可见时暂停）。
          </div>
        </section>

        {/* 本地免鉴权 */}
        <section className="card settings-card">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="key" size={16} /> 本地免鉴权
              </h2>
              <div className="settings-card__sub">
                单用户本地模式：所有 API 不再校验 token；旧链接的 <code>?token=</code> 与 <code>X-Manju-Token</code> 会被忽略
              </div>
            </div>
            <Badge tone="success" size="sm">
              <Icon name="shield" size={11} /> 免鉴权已启用
            </Badge>
          </div>
          <div className="auth-note">
            <div className="auth-note__row">
              <span className="auth-note__icon">
                <Icon name="checkCircle" size={16} />
              </span>
              <div>
                <div className="auth-note__title">无需 Token / 登录 / 账号</div>
                <div className="auth-note__desc">
                  后端 <code>require_token</code> 已改为 no-op；前端不再要求保存或输入 token，也不发送 <code>X-Manju-Token</code>。
                  浏览器里旧的 <code>manju.token</code> 会在打开页面时自动清除；即使残留含中文的旧值或非法字符，也不会再让请求被误判为“后端离线”。
                </div>
              </div>
            </div>
            <div className="auth-note__row">
              <span className="auth-note__icon">
                <Icon name="shield" size={16} />
              </span>
              <div>
                <div className="auth-note__title">安全边界（请保持本机）</div>
                <div className="auth-note__desc">
                  后端仅绑定 <code>127.0.0.1</code>，请勿把 8780 暴露到局域网/公网；本地任意脚本/Agent 均可访问 API（单用户全权）。
                  18+ 内容闸门、确认阈值与旧版保留仍生效。
                </div>
              </div>
            </div>
          </div>
          <div className="auth-actions">
            <Button size="sm" variant="secondary" icon="refresh" onClick={() => { void refreshStatus(); void refreshProjects(); void refreshQueue(); void refreshQueueJobs() }}>
              刷新连接与队列状态
            </Button>
            <Button size="sm" variant="ghost" icon="trash" onClick={clearLegacyToken}>
              清除旧 token 残留
            </Button>
            <span className="token-status">
              <span className="muted">/api/status：</span>
              {!backendOnline ? (
                <Badge tone="neutral" size="sm">后端离线</Badge>
              ) : statusError ? (
                <Badge tone="danger" size="sm">{statusError.code}：{statusError.message}</Badge>
              ) : (
                <Badge tone="success" size="sm">
                  <Icon name="checkCircle" size={11} /> 可访问（免鉴权）
                </Badge>
              )}
            </span>
          </div>
        </section>

        {/* 主题 */}
        <section className="card settings-card">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="sun" size={16} /> 外观与主题
              </h2>
              <div className="settings-card__sub">CSS 变量主题；媒体中性画布；状态色固定语义；默认跟随系统（深色优先）</div>
            </div>
            <Badge tone="neutral" size="sm">
              当前：{resolvedTheme === 'dark' ? '深色' : '浅色'}
            </Badge>
          </div>
          <div className="theme-picker">
            <Segmented
              ariaLabel="主题"
              options={[
                { value: 'auto', label: '跟随系统', icon: 'monitor' },
                { value: 'light', label: '浅色', icon: 'sun' },
                { value: 'dark', label: '深色', icon: 'moon' },
              ]}
              value={themePref}
              onChange={(v) => setTheme(v as ThemePref)}
            />
            <div className="theme-preview">
              <div className="theme-preview__swatch theme-preview__swatch--accent" />
              <div className="theme-preview__swatch theme-preview__swatch--success" />
              <div className="theme-preview__swatch theme-preview__swatch--warn" />
              <div className="theme-preview__swatch theme-preview__swatch--danger" />
              <div className="theme-preview__swatch theme-preview__swatch--stale" />
              <div className="theme-preview__swatch theme-preview__swatch--violet" />
              <span className="muted">状态语义：成功 / 警告 / 失败 / 待重跑 / 锁定</span>
            </div>
            <Checkbox
              checked={adultThumbBlur}
              onChange={toggleAdultThumbBlur}
              label="18+ 项目封面缩略图默认模糊"
              hint="已生效：项目列表等封面缩略图对 18+ 项目默认模糊；关闭后直接显示封面。设置保存在本机浏览器。"
            />
          </div>
          <div className="theme-notes">
            <div>
              <Icon name="info" size={12} /> 状态不只靠颜色：徽章同时带图标与文字；对比度目标 ≥4.5:1。
            </div>
          </div>
        </section>

        {/* 缺件与体检（默认折叠；需要时展开或点运行体检自动展开） */}
        <section className={cls('card settings-card settings-card--wide settings-fold', !doctorOpen && 'is-collapsed')}>
          <div className="settings-card__head">
            <button
              type="button"
              className="settings-fold__toggle"
              onClick={() => setDoctorOpen((v) => !v)}
              aria-expanded={doctorOpen}
              title={doctorOpen ? '收起缺件与体检' : '展开缺件与体检'}
            >
              <Icon name={doctorOpen ? 'chevronDown' : 'chevronRight'} size={16} />
              <span>
                <span className="settings-fold__title">
                  <Icon name="alertTriangle" size={16} /> 缺件与体检
                </span>
                <span className="settings-card__sub">
                  缺件清单 + 体检（registry / ComfyUI / Tela / ffmpeg / disk / db）；默认收起，点此展开
                </span>
              </span>
            </button>
            <div className="settings-card__badges">
              {modelsDemo ? <Badge tone="violet" size="sm">演示清单</Badge> : null}
              <Badge tone={missingModels.length ? 'warn' : 'success'} size="sm">
                缺件 {missingModels.length} · 可用 {availableModels.length}
              </Badge>
              <Button size="sm" variant="secondary" icon="cpu" onClick={() => void doDoctor()} loading={doctorBusy}>
                运行体检
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={doctorOpen ? 'chevronDown' : 'chevronRight'}
                onClick={() => setDoctorOpen((v) => !v)}
                aria-expanded={doctorOpen}
              >
                {doctorOpen ? '收起' : '展开'}
              </Button>
            </div>
          </div>

          {doctorOpen ? (
            <>
          {modelsLoading ? (
            <div className="settings-skel">
              <Skeleton height={32} />
              <Skeleton height={32} />
              <Skeleton height={32} />
            </div>
          ) : (
            <div className="models-two">
              <div className="models-col">
                <div className="models-col__title">
                  <Icon name="alertTriangle" size={13} /> 缺件清单（不自动回落）
                  {modelsError ? <span className="muted">（{modelsDemo ? '演示数据' : modelsError}）</span> : null}
                </div>
                {missingModels.length === 0 ? (
                  <div className="models-empty">
                    <Icon name="checkCircle" size={15} /> 当前无缺件记录
                  </div>
                ) : (
                  <ul className="models-list">
                    {missingModels.map((m) => (
                      <li key={m.id} className="model-row model-row--missing">
                        <span className="model-row__name mono" title={m.id}>{m.file ?? m.name ?? m.id}</span>
                        <span className="model-row__notes" title={m.notes}>{m.notes ?? m.kind ?? ''}</span>
                        <Badge tone="danger" size="sm">缺件</Badge>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="models-note">
                  <Icon name="info" size={12} /> 缺件标灰、不自动回落；C08 阻断并给替代/下载；缺件模型以 registry 登记为准。
                </div>
              </div>
              <div className="models-col">
                <div className="models-col__title">
                  <Icon name="checkCircle" size={13} /> 可用模型（示例摘要）
                </div>
                <ul className="models-list models-list--ok">
                  {availableModels.slice(0, 8).map((m) => (
                    <li key={m.id} className="model-row">
                      <span className="model-row__name mono" title={m.id}>{m.file ?? m.name ?? m.id}</span>
                      <span className="model-row__notes" title={m.notes}>{m.kind ?? ''}{m.status && m.status !== 'available' ? ` · ${m.status}` : ''}</span>
                      <Badge tone="success" size="sm">在盘</Badge>
                    </li>
                  ))}
                  {availableModels.length > 8 ? <li className="models-more">… 还有 {availableModels.length - 8} 个（完整清单由 /api/models 提供）</li> : null}
                </ul>
              </div>
            </div>
          )}

          {doctorError ? <ErrorCard compact title="体检失败" error={{ message: doctorError }} /> : null}
          {doctor ? (
            <div className="doctor-result">
              <div className="doctor-result__title">
                <Icon name="shield" size={14} /> 体检结果
                {typeof doctor.ok === 'boolean' ? (
                  <Badge tone={doctor.ok ? 'success' : 'warn'} size="sm">
                    {doctor.ok ? '总体通过' : '有告警/失败项'}
                  </Badge>
                ) : null}
                {doctor.version ? <span className="muted">v{String(doctor.version)}</span> : null}
              </div>
              {Array.isArray(doctor.checks) ? (
                <ul className="doctor-checks">
                  {(doctor.checks as { name?: string; ok?: boolean; detail?: unknown; errors?: string[]; warns?: string[] }[])
                    .filter((c) => c.name !== 'tela')
                    .map((c, i) => (
                    <li key={i} className={c.ok ? 'is-ok' : 'is-bad'}>
                      <Icon name={c.ok ? 'checkCircle' : 'alertTriangle'} size={14} />
                      <span className="doctor-checks__name">{c.name ?? 'check'}</span>
                      <span className="doctor-checks__detail">
                        {typeof c.detail === 'object' && c.detail != null ? JSON.stringify(c.detail) : String(c.detail ?? '')}
                        {Array.isArray(c.errors) && c.errors.length ? ` · errors: ${c.errors.join('；')}` : ''}
                        {Array.isArray(c.warns) && c.warns.length ? ` · warns: ${c.warns.slice(0, 3).join('；')}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <pre>{JSON.stringify(doctor, null, 2)}</pre>
              )}
              <details className="doctor-result__raw">
                <summary>原始 JSON</summary>
                <pre>{JSON.stringify(doctor, null, 2)}</pre>
              </details>
            </div>
          ) : null}
            </>
          ) : null}
        </section>

        {/* DSH 智能体 */}
        <section className="card settings-card">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="sparkles" size={16} /> DSH 智能体
              </h2>
              <div className="settings-card__sub">
                AI 助手模型切换（下一条消息 / 新对话生效）· DSH 连接状态 · 助手任务（只读）
              </div>
            </div>
            <Badge tone={status?.dsh?.connected ? 'success' : 'neutral'} size="sm">
              {status?.dsh?.connected ? '已配置' : '未连接'}
            </Badge>
          </div>
          <div className="dsh-block">
            <div className="dsh-field">
              <span className="dsh-field__label">当前助手模型</span>
              {assistantCatalog && !assistantDshConnected ? (
                <div className="dsh-model-note dsh-model-note--warn">
                  DSH 未连接{assistantCatalog.dsh?.error ? `：${assistantCatalog.dsh.error}` : ''}。连接后可在此切换模型。
                </div>
              ) : assistantModels.error && !assistantCatalog ? (
                <div className="dsh-model-note dsh-model-note--error">
                  读取模型目录失败：{assistantModels.error}
                </div>
              ) : (
                <>
                  <AssistantModelSelect
                    catalog={assistantCatalog}
                    loading={assistantModels.loading}
                    saving={assistantModels.saving}
                    disabled={!assistantDshConnected}
                    size="md"
                    wrapperClassName="dsh-model-select"
                    ariaLabel="当前助手模型（下一条消息生效）"
                    onChange={(value) => void assistantModels.select(value)}
                    onEffortChange={(value) => void assistantModels.selectEffort(value)}
                  />
                  {assistantModelEmpty ? (
                    <div className="dsh-model-note">
                      DSH 未提供模型目录，使用默认模型
                      {assistantSelected ? '；可选择「跟随 DSH 默认」清除当前选择' : ''}。
                    </div>
                  ) : null}
                  {assistantCatalog ? (
                    <div className="dsh-model-current">
                      <span>
                        当前生效：
                        <code>{assistantEffective ? modelRefLabel(assistantEffective) : 'DSH 默认模型'}</code>
                        {assistantSelected ? '（手动选择）' : '（跟随 DSH 默认）'}
                      </span>
                      {assistantSelected ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="x"
                          disabled={assistantModels.saving || !assistantDshConnected}
                          onClick={() => void assistantModels.select(DEFAULT_MODEL_VALUE)}
                          title="清除手动选择，恢复跟随 DSH 默认模型"
                        >
                          清除选择
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
              {assistantModels.error && assistantCatalog ? (
                <div className="dsh-model-note dsh-model-note--error">操作失败：{assistantModels.error}</div>
              ) : null}
              <span className="muted">
                切换在下一条消息 / 新对话生效；当前会话可继续使用。模型目录与选择由 DSH 提供，失败时不会伪造成功。
              </span>
            </div>
            <div className="dsh-actions">
              <Button
                variant="secondary"
                icon="external"
                onClick={() => {
                  try {
                    window.open(dshOpenUrl, '_blank', 'noopener,noreferrer')
                    toast('已尝试打开 DSH', { tone: 'info', detail: dshOpenUrl })
                  } catch {
                    toast('无法打开 DSH 窗口', { tone: 'warn', detail: `请手动打开 ${dshOpenUrl}` })
                  }
                }}
              >
                打开 DSH
              </Button>
              <Button
                variant="ghost"
                icon="refresh"
                onClick={() => void assistantModels.refresh(true)}
                loading={assistantModels.loading}
                disabled={assistantModels.saving}
              >
                刷新模型
              </Button>
            </div>
            <div className="dsh-inbox">
              <div className="dsh-inbox__head">
                <Icon name="list" size={13} /> 助手任务
                <Badge tone={tasksLive ? 'info' : 'neutral'} size="sm">
                  活动 {tasks?.live_count ?? 0} · 完成 {tasks?.done_count ?? 0}
                </Badge>
                {tasksError && tasks ? (
                  <span className="muted">刷新失败，显示上次结果</span>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  icon="refresh"
                  loading={tasksRefreshing}
                  onClick={() => void refreshTasksNow()}
                >
                  刷新任务
                </Button>
              </div>
              {tasksError && !tasks ? (
                <ErrorCard
                  compact
                  title="读取助手任务失败"
                  error={{ code: tasksError.code, message: tasksError.message, fix: tasksError.fix }}
                  onRetry={() => void refreshTasksNow()}
                />
              ) : null}
              {tasksError && tasks ? (
                <InlineNote tone="warn">
                  刷新失败（{tasksError.code}）：{tasksError.message}
                  {tasksError.fix ? ` · ${tasksError.fix}` : ''}。下方为上次成功读取的结果。
                </InlineNote>
              ) : null}
              {tasksLoading && !tasks ? (
                <div className="dsh-inbox__empty">正在读取助手任务…</div>
              ) : tasks && tasks.items.length === 0 ? (
                <div className="dsh-inbox__empty">当前没有任务</div>
              ) : tasks && tasks.items.length > 0 ? (
                <ul className="models-list">
                  {tasks.items.map((t, i) => {
                    const meta = taskStatusMeta(String(t.status ?? ''))
                    return (
                      <li key={t.id || `task-${i}`} className="model-row" title={taskTooltip(t)}>
                        <Badge tone="outline" size="sm">{t.type || 'task'}</Badge>
                        <Badge tone={meta.tone} size="sm">{meta.label}</Badge>
                        <span className="model-row__notes" title={t.message_preview || undefined}>
                          {t.message_preview || '（无消息预览）'}
                        </span>
                        <span className="muted">{fmtDateTime(t.created_at)}</span>
                      </li>
                    )
                  })}
                </ul>
              ) : null}
              <div className="muted" style={{ fontSize: '10.5px', marginTop: '6px' }}>
                只读：不会领取或修改 DSH 任务。{tasksLive ? '有活动任务，每 5 秒自动刷新' : '当前无活动任务，每 8 秒自动刷新'}
                {tasks ? '；离开页面时停止轮询。' : '。'}
              </div>
            </div>
            <InlineNote tone="info">
              智能体与界面同权、同校验、同事件；高风险仍需确认；不把 token/密钥放进对话或日志。完整对话入口见 DSH 插件 <code>dsh-manju-workbench</code>。
            </InlineNote>
          </div>
        </section>

        {/* 数据与存储 */}
        <section className="card settings-card">
          <div className="settings-card__head">
            <div>
              <h2>
                <Icon name="folder" size={16} /> 数据与存储
              </h2>
              <div className="settings-card__sub">DB 为配置/覆盖/选择/事件唯一真源；project.json 为原子导出+兼容层；projects/ 为产物真源</div>
            </div>
          </div>
          <dl className="kv settings-kv-list">
            <div>
              <dt>home</dt>
              <dd>
                <span className="kv__sub mono">{status?.home ?? '—'}</span>
              </dd>
            </div>
            <div>
              <dt>projects</dt>
              <dd>
                <span className="kv__sub mono">{status?.projects_dir ?? 'projects/'}</span>
              </dd>
            </div>
            <div>
              <dt>registry</dt>
              <dd>
                <span className="kv__sub mono">{status?.registry_dir ?? 'registry/'}</span>
              </dd>
            </div>
            <div>
              <dt>鉴权</dt>
              <dd>
                <span className="kv__sub mono">本地免鉴权（无 token 校验；data/token.txt 旧文件已不使用）</span>
              </dd>
            </div>
            <div>
              <dt>日志</dt>
              <dd>
                <span className="kv__sub mono">logs/app.log · logs/worker.log</span>
              </dd>
            </div>
          </dl>
          <div className="storage-actions">
            <Button size="sm" variant="secondary" icon="save" loading={backupBusy} onClick={() => void doBackup()}>
              备份数据
            </Button>
            <Button size="sm" variant="ghost" icon="upload" onClick={openRestore}>
              恢复备份
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" loading={rebuildBusy} onClick={() => void doRebuild()}>
              重建索引
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" loading={backupsLoading} onClick={() => void loadBackups()}>
              刷新备份列表
            </Button>
          </div>

          {lastRestore ? (
            <InlineNote tone="success">
              已恢复 <code>{lastRestore.restored}</code>；恢复前的安全备份：<code>{lastRestore.safety_backup}</code>
              {countsSummary(lastRestore.counts) ? `（${countsSummary(lastRestore.counts)}）` : ''}。
              <strong>请刷新页面</strong>以加载最新配置与项目。
            </InlineNote>
          ) : null}
          {backupActionError ? (
            <ErrorCard
              compact
              title="备份失败"
              error={{ code: backupActionError.code, message: backupActionError.message, fix: backupActionError.fix }}
            />
          ) : null}
          {rebuildError ? (
            <ErrorCard
              compact
              title="重建索引失败"
              error={{ code: rebuildError.code, message: rebuildError.message, fix: rebuildError.fix }}
            />
          ) : null}
          {lastRebuild ? (
            <InlineNote tone="success">
              索引已重建：写入 {lastRebuild.written ? '是' : '否'} · 变更 {lastRebuild.changed} 项 · 共 {lastRebuild.items} 项 · 缺失{' '}
              {lastRebuild.missing_count} · 目录外 {lastRebuild.extra_count}；registry 指纹{' '}
              <code>{lastRebuild.registry_fingerprint}</code>；ComfyUI 根目录 <code>{lastRebuild.comfy_root}</code>。
            </InlineNote>
          ) : null}

          <div>
            <div className="models-col__title">
              <Icon name="save" size={13} /> 最近备份
              {backupsKeep != null ? <span className="muted">保留最近 {backupsKeep} 份</span> : null}
              <span className="muted">共 {backupsTotal} 份</span>
            </div>
            {backupsError ? (
              <ErrorCard
                compact
                title="读取备份列表失败"
                error={{ code: backupsError.code, message: backupsError.message, fix: backupsError.fix }}
                onRetry={() => void loadBackups()}
              />
            ) : backupsLoading && backups.length === 0 ? (
              <div className="settings-skel">
                <Skeleton height={30} />
                <Skeleton height={30} />
              </div>
            ) : backups.length === 0 ? (
              <div className="dsh-inbox__empty">
                还没有备份。点击「备份数据」会生成一个 zip（含 DB、projects、registry 等），并自动清理超出保留数量的旧备份。
              </div>
            ) : (
              <ul className="models-list">
                {backups.map((b) => (
                  <li key={b.name} className="model-row">
                    <span className="model-row__name mono" title={b.name}>{b.name}</span>
                    <span className="model-row__notes">
                      {fmtBytes(b.size_bytes)} · {fmtDateTime(b.created_at)}
                    </span>
                    <a
                      className="btn btn--ghost btn--sm"
                      href={backupDownloadUrl(b.name)}
                      download={b.name}
                      title={`下载 ${b.name}`}
                      style={{ textDecoration: 'none' }}
                    >
                      <Icon name="download" size={14} />
                      <span className="btn__label">下载</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="settings-foot">
            <span>
              <Icon name="shield" size={12} /> 本地免鉴权 · 仅 127.0.0.1 · 不存 DSH 凭据 · 不暴露局域网 · 不联网上报
            </span>
            <span>前端 v0.1.0 · React 18 + Vite + TS</span>
          </div>
        </section>
      </div>

      <Modal
        open={restoreOpen}
        onClose={closeRestore}
        title="恢复备份"
        subtitle="选择一个备份并确认；恢复会覆盖当前 DB、projects 与 registry"
        icon="upload"
        size="md"
        tone="warn"
        dismissible={!restoreBusy}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={closeRestore} disabled={restoreBusy}>
              取消
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon="upload"
              loading={restoreBusy}
              disabled={!restoreName || !restoreConfirm}
              title={!restoreName ? '请先选择要恢复的备份' : !restoreConfirm ? '请先勾选确认' : undefined}
              onClick={() => void doRestore()}
            >
              确认恢复
            </Button>
          </>
        }
      >
        <div className="dsh-block">
          {backupsError ? (
            <ErrorCard
              compact
              title="读取备份列表失败"
              error={{ code: backupsError.code, message: backupsError.message, fix: backupsError.fix }}
              onRetry={() => void loadBackups()}
            />
          ) : backupsLoading && backups.length === 0 ? (
            <Skeleton height={72} />
          ) : backups.length === 0 ? (
            <div className="dsh-inbox__empty">没有可用备份。请先关闭本窗口并点击「备份数据」。</div>
          ) : (
            <div className="models-list" role="radiogroup" aria-label="选择要恢复的备份">
              {backups.map((b) => {
                const active = restoreName === b.name
                return (
                  <button
                    key={b.name}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={cls('model-row', active && 'is-active')}
                    onClick={() => {
                      setRestoreName(b.name)
                      setRestoreConfirm(false)
                      setRestoreError(null)
                    }}
                    style={{
                      cursor: 'pointer',
                      textAlign: 'left',
                      borderColor: active ? 'var(--accent)' : undefined,
                      background: active ? 'var(--accent-soft)' : undefined,
                    }}
                  >
                    <Icon name={active ? 'checkCircle' : 'circle'} size={15} />
                    <span className="model-row__name mono" title={b.name}>{b.name}</span>
                    <span className="model-row__notes">
                      {fmtBytes(b.size_bytes)} · {fmtDateTime(b.created_at)}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {restoreName ? (
            <InlineNote tone="warn">
              将用 <code>{restoreName}</code> 覆盖当前数据库、projects 与 registry；恢复前会自动在 data/backups
              生成一份安全备份。恢复期间不要提交新任务。
            </InlineNote>
          ) : null}
          <Checkbox
            checked={restoreConfirm}
            onChange={setRestoreConfirm}
            disabled={!restoreName || restoreBusy}
            label="我确认覆盖当前 DB/projects/registry，恢复前会自动生成安全备份"
          />
          {restoreError ? (
            <ErrorCard
              compact
              title="恢复失败"
              error={{ code: restoreError.code, message: restoreError.message, fix: restoreError.fix }}
            />
          ) : null}
        </div>
      </Modal>
    </div>
  )
}
