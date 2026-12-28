import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { ApiError, errorText, getTokenInfo, initTokenFromUrl, isApiError, saveToken, type TokenInfo } from '../api/client'
import { DEMO_PROJECTS, demoStatus } from '../api/demoData'
import { getHealth, getQueue, getStatus, listProjects } from '../api/endpoints'
import type { HealthResponse, ProjectSummary, QueueInfo, StatusResponse, ToastItem, ToastTone } from '../api/types'
import { readJson, STORAGE_KEYS, writeJson } from '../lib/storage'
import { applyTheme, readThemePref, resolveTheme, saveThemePref, watchSystemTheme, type ResolvedTheme, type ThemePref } from '../lib/theme'
import type { SavedCombo } from '../api/types'

export interface AppContextValue {
  tokenInfo: TokenInfo
  setToken: (token: string) => void
  themePref: ThemePref
  resolvedTheme: ResolvedTheme
  setTheme: (pref: ThemePref) => void
  health: HealthResponse | null
  status: StatusResponse | null
  statusLoading: boolean
  statusError: ApiError | null
  backendOnline: boolean
  refreshStatus: () => Promise<void>
  projects: ProjectSummary[]
  projectsLoading: boolean
  projectsError: ApiError | null
  projectsDemo: boolean
  refreshProjects: () => Promise<void>
  queue: QueueInfo | null
  queueDemo: boolean
  queueLoading: boolean
  refreshQueue: () => Promise<void>
  toasts: ToastItem[]
  toast: (title: string, opts?: { tone?: ToastTone; detail?: string; scope?: string }) => number
  dismissToast: (id: number) => void
  myCombos: SavedCombo[]
  saveMyCombo: (combo: SavedCombo) => void
  deleteMyCombo: (id: string) => void
  dshOpenUrl: string
  demoStatusData: StatusResponse
}

const AppContext = createContext<AppContextValue | null>(null)

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp 必须在 AppProvider 内使用')
  return ctx
}

const DEMO_STATUS = demoStatus()

export function AppProvider({ children }: { children: ReactNode }): JSX.Element {
  const initialToken = useMemo<TokenInfo>(() => initTokenFromUrl(), [])
  const [tokenInfo, setTokenInfo] = useState<TokenInfo>(initialToken)
  const [themePref, setThemePref] = useState<ThemePref>(() => readThemePref())
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => resolveTheme(readThemePref()))

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState<ApiError | null>(null)
  const [backendOnline, setBackendOnline] = useState(false)

  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [projectsError, setProjectsError] = useState<ApiError | null>(null)
  const [projectsDemo, setProjectsDemo] = useState(false)

  const [queue, setQueue] = useState<QueueInfo | null>(null)
  const [queueDemo, setQueueDemo] = useState(false)
  const [queueLoading, setQueueLoading] = useState(false)

  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastId = useRef(1)
  const timers = useRef<Map<number, number>>(new Map())

  const [myCombos, setMyCombos] = useState<SavedCombo[]>(() => readJson<SavedCombo[]>(STORAGE_KEYS.myCombos, []))

  /* ----------------------------------------------------------- theme */
  useEffect(() => {
    setResolvedTheme(applyTheme(themePref))
    const off = watchSystemTheme(() => {
      if (themePref === 'auto') setResolvedTheme(applyTheme('auto'))
    })
    return off
  }, [themePref])

  const setTheme = useCallback((pref: ThemePref) => {
    setThemePref(pref)
    setResolvedTheme(saveThemePref(pref))
  }, [])

  /* ----------------------------------------------------------- toasts */
  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer) {
      window.clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const toast = useCallback(
    (title: string, opts: { tone?: ToastTone; detail?: string; scope?: string } = {}): number => {
      const id = toastId.current
      toastId.current += 1
      const item: ToastItem = { id, tone: opts.tone ?? 'info', title, detail: opts.detail, scope: opts.scope }
      setToasts((prev) => [...prev.slice(-3), item])
      const timer = window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
        timers.current.delete(id)
      }, opts.tone === 'danger' ? 8000 : 5200)
      timers.current.set(id, timer)
      return id
    },
    [],
  )

  useEffect(() => {
    const map = timers.current
    return () => {
      map.forEach((t) => window.clearTimeout(t))
      map.clear()
    }
  }, [])

  /* ----------------------------------------------------------- status */
  const refreshStatus = useCallback(async () => {
    setStatusLoading(true)
    let h: HealthResponse | null = null
    try {
      h = await getHealth()
      setHealth(h)
      setBackendOnline(true)
    } catch {
      setHealth(null)
      setBackendOnline(false)
    }
    try {
      const st = await getStatus()
      setStatus(st)
      setStatusError(null)
    } catch (e) {
      setStatus(null)
      setStatusError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setStatusLoading(false)
    }
  }, [])

  /* ---------------------------------------------------------- projects */
  const refreshProjects = useCallback(async () => {
    setProjectsLoading(true)
    try {
      const items = await listProjects()
      setProjects(items)
      setProjectsDemo(false)
      setProjectsError(null)
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setProjectsError(err)
      // 仅网络错误 / 真正 5xx 才降级演示；其它错误如实展示错误态（本地免鉴权，不应再出现 401）
      if (err.network || err.status >= 500 || err.status === 0) {
        setProjects(DEMO_PROJECTS)
        setProjectsDemo(true)
      } else {
        setProjects([])
        setProjectsDemo(false)
      }
    } finally {
      setProjectsLoading(false)
    }
  }, [])

  /* ------------------------------------------------------------- queue */
  const refreshQueue = useCallback(async () => {
    setQueueLoading(true)
    try {
      const q = await getQueue()
      setQueue(q)
      setQueueDemo(false)
      setBackendOnline(true)
    } catch (e) {
      setQueue(null)
      const network = isApiError(e) && e.network
      setQueueDemo(network)
      if (network) setBackendOnline(false)
    } finally {
      setQueueLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
    void refreshProjects()
    void refreshQueue()
  }, [refreshStatus, refreshProjects, refreshQueue])

  // 后端短暂重启/启动较慢时自动恢复：离线期间每 4s 重试 health，
  // 恢复后立刻刷新项目与队列，避免页面一直停在“演示数据/后端离线”。
  useEffect(() => {
    if (backendOnline) return
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshStatus()
    }, 4000)
    return () => window.clearInterval(t)
  }, [backendOnline, refreshStatus])

  useEffect(() => {
    if (!backendOnline) return
    void refreshProjects()
    void refreshQueue()
  }, [backendOnline, refreshProjects, refreshQueue])

  // 切回标签页/窗口或网络恢复时立刻重连。浏览器会对后台标签页的定时器节流，
  // 只靠 setInterval 会让“后端重启后页面一直灰着/ComfyUI 红灯”停留很久。
  useEffect(() => {
    const onWake = () => {
      if (document.visibilityState === 'visible') {
        void refreshStatus()
        void refreshQueue()
      }
    }
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('focus', onWake)
    window.addEventListener('online', onWake)
    return () => {
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('focus', onWake)
      window.removeEventListener('online', onWake)
    }
  }, [refreshStatus, refreshQueue])

  // 状态灯定期自愈：/api/status 在 ComfyUI 忙时可能偶发慢/超时，不能等到用户刷新页面。
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshStatus()
    }, 20000)
    return () => window.clearInterval(t)
  }, [refreshStatus])

  // 队列轮询（6s，页面隐藏时跳过）
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshQueue()
    }, 6000)
    return () => window.clearInterval(t)
  }, [refreshQueue])

  /* ------------------------------------------------------------- token */
  const setToken = useCallback(
    (token: string) => {
      saveToken(token)
      const info = getTokenInfo()
      setTokenInfo(info)
      void refreshStatus()
      void refreshProjects()
      void refreshQueue()
    },
    [refreshStatus, refreshProjects, refreshQueue],
  )

  /* --------------------------------------------------------- my combos */
  const saveMyCombo = useCallback((combo: SavedCombo) => {
    setMyCombos((prev) => {
      const next = [combo, ...prev.filter((c) => c.id !== combo.id)]
      writeJson(STORAGE_KEYS.myCombos, next)
      return next
    })
  }, [])

  const deleteMyCombo = useCallback((id: string) => {
    setMyCombos((prev) => {
      const next = prev.filter((c) => c.id !== id)
      writeJson(STORAGE_KEYS.myCombos, next)
      return next
    })
  }, [])

  const dshOpenUrl = status?.dsh?.url || 'http://127.0.0.1:50747'

  const value = useMemo<AppContextValue>(
    () => ({
      tokenInfo,
      setToken,
      themePref,
      resolvedTheme,
      setTheme,
      health,
      status,
      statusLoading,
      statusError,
      backendOnline,
      refreshStatus,
      projects,
      projectsLoading,
      projectsError,
      projectsDemo,
      refreshProjects,
      queue,
      queueDemo,
      queueLoading,
      refreshQueue,
      toasts,
      toast,
      dismissToast,
      myCombos,
      saveMyCombo,
      deleteMyCombo,
      dshOpenUrl,
      demoStatusData: DEMO_STATUS,
    }),
    [
      tokenInfo,
      setToken,
      themePref,
      resolvedTheme,
      setTheme,
      health,
      status,
      statusLoading,
      statusError,
      backendOnline,
      refreshStatus,
      projects,
      projectsLoading,
      projectsError,
      projectsDemo,
      refreshProjects,
      queue,
      queueDemo,
      queueLoading,
      refreshQueue,
      toasts,
      toast,
      dismissToast,
      myCombos,
      saveMyCombo,
      deleteMyCombo,
      dshOpenUrl,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
