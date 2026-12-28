/**
 * 全平台悬浮 AI 助手（FloatingAssistant）
 *
 * - 右下角固定入口，所有工坊页面可用；面板内复用 `/api/assistant/*` 与完整助手页同一后端会话。
 * - 只在面板打开时同步 / 轮询：关闭面板即停止轮询；完整页 `/assistant` 不挂载本组件，避免双轮询。
 * - 不实现任何业务逻辑：消息全部交给 DSH Agent 调用 mw_* 工具执行。
 * - 使用现有设计 token / Button / Badge / Select / Modal / MessageBubble，且不使用 useShellScope。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import {
  assistantDshUrl,
  cancelAssistant,
  checkHealth,
  createAssistantConversation,
  deleteAssistantConversation,
  getAssistantConversations,
  getAssistantMessages,
  getAssistantStatus,
  pollAssistant,
  selectAssistantConversation,
  sendAssistantChat,
  syncAssistantDsh,
  type AssistantChatContext,
  type AssistantConversationSummary,
  type AssistantDshInfo,
  type AssistantKnowledgeRef,
  type AssistantMessage,
  type AssistantMessagesResponse,
  type AssistantPendingQuestion,
  type AssistantRunStatus,
  type AssistantStatus,
  type AssistantTurnResponse,
} from '../api/assistant'
import type { KnowledgeEntry } from '../api/knowledge'
import { useApp } from '../state/AppContext'
import { navigate, type RouteInfo } from '../lib/router'
import { cls } from '../lib/format'
import { Badge, Button, IconButton, InlineNote, Kbd, Modal, Select, Spinner } from './ui/ui'
import { Icon } from './ui/Icon'
import { MessageBubble, OpenDshLink, QUICK_COMMANDS, type QuickCommand } from '../pages/AssistantPage'
import { AssistantModelSelect, useAssistantModels } from './AssistantModelPicker'
import { AssistantConversationList } from './AssistantConversationList'
import { PendingQuestions } from './PendingQuestions'
import { KNOWLEDGE_REF_MAX, KnowledgePicker, KnowledgeRefChips } from './KnowledgePicker'
import '../styles/assistant.css'

const POLL_INTERVAL_MS = 800
const MAX_POLL_FAILURES = 3
const PANEL_SIZE_KEY = 'manju.assistant.panel.size'
const DEFAULT_PANEL_SIZE = { width: 392, height: 640 }

function readPanelSize(): { width: number; height: number } {
  try {
    const raw = window.localStorage.getItem(PANEL_SIZE_KEY)
    if (!raw) return DEFAULT_PANEL_SIZE
    const parsed = JSON.parse(raw) as { width?: unknown; height?: unknown }
    const width = Number(parsed.width)
    const height = Number(parsed.height)
    if (!Number.isFinite(width) || !Number.isFinite(height)) return DEFAULT_PANEL_SIZE
    return { width, height }
  } catch {
    return DEFAULT_PANEL_SIZE
  }
}

function toApiError(e: unknown): ApiError {
  return isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
}

/** 当前 hash 路由是否处于项目页（/p/:pid...），用于默认项目上下文。 */
function projectPidFromRoute(route: RouteInfo): string {
  return route.segments[0] === 'p' && route.segments[1] ? route.segments[1] : ''
}

export interface FloatingAssistantProps {
  route: RouteInfo
}

/** 画布「问 AI」事件 detail；字段与 CanvasPage.askAi 对齐。 */
interface CanvasContextDetail {
  pid?: string
  project_id?: string
  project_title?: string
  nodeIds?: string[]
  selectedNodeIds?: string[]
  nodes?: Array<{ id?: string; type?: string; title?: string; ref_id?: string | null; data?: unknown }>
  edge_count?: number
  ts?: number
}

export function FloatingAssistant({ route }: FloatingAssistantProps): JSX.Element {
  const app = useApp()
  const { projects, toast } = app

  const routePid = projectPidFromRoute(route)

  /* ------------------------------------------------------------- 面板开关 */
  const [open, setOpen] = useState(false)
  const openRef = useRef(false)
  const fabRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLElement | null>(null)
  const [panelSize, setPanelSize] = useState(readPanelSize)

  /* --------------------------------------------------------- 助手模型目录 */
  // 仅在面板打开时拉取；关闭面板后不轮询。
  const assistantModels = useAssistantModels({ enabled: open, toast })

  /* ------------------------------------------------------------- 会话状态 */
  const [selectedPid, setSelectedPid] = useState<string>(() => routePid)
  const [canvasCtx, setCanvasCtx] = useState<CanvasContextDetail | null>(null)
  const [messages, setMessages] = useState<AssistantMessage[]>([])
  const [dsh, setDsh] = useState<AssistantDshInfo | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [conversationTitle, setConversationTitle] = useState('新对话')
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyBusy, setHistoryBusy] = useState(false)
  const [runStatus, setRunStatus] = useState<AssistantRunStatus>('idle')
  const [pendingInput, setPendingInput] = useState<string[]>([])
  const [pendingQuestions, setPendingQuestions] = useState<AssistantPendingQuestion[]>([])
  const [turnError, setTurnError] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [pendingUser, setPendingUser] = useState<{ content: string; ts: string; refs?: AssistantKnowledgeRef[] } | null>(null)
  const [selectedKnowledge, setSelectedKnowledge] = useState<KnowledgeEntry[]>([])
  const [knowledgePickerOpen, setKnowledgePickerOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<{ error: ApiError; message: string; knowledge?: AssistantKnowledgeRef[] } | null>(null)
  const [pollError, setPollError] = useState<ApiError | null>(null)
  const [pollNonce, setPollNonce] = useState(0)
  const [cancelling, setCancelling] = useState(false)
  const [checkingInput, setCheckingInput] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [selfCheckLoading, setSelfCheckLoading] = useState(false)
  const [dshSyncing, setDshSyncing] = useState(false)

  /* ----------------------------------------------------------------- refs */
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const streamRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  const forceScrollRef = useRef(false)
  const composingRef = useRef(false)
  const sendingRef = useRef(false)
  const loadingRef = useRef(false)
  const sessionIdRef = useRef<string | null>(null)
  const conversationIdRef = useRef<string | null>(null)
  const resumeTokenRef = useRef(0)
  /** 取消 / 重置 / 关闭时递增：让在途的 poll / resume 结果失效。 */
  const epochRef = useRef(0)
  /** 当前引用的技能/经验（发送时从 ref 读取，避免闭包拿到旧值）。 */
  const knowledgeRefsRef = useRef<KnowledgeEntry[]>([])

  useEffect(() => {
    knowledgeRefsRef.current = selectedKnowledge
  }, [selectedKnowledge])

  useEffect(() => {
    openRef.current = open
  }, [open])

  // 路由里的项目作为默认上下文；用户手动改选后，只要路由项目没变就保留选择。
  useEffect(() => {
    setSelectedPid(routePid)
  }, [routePid])

  // 画布「问 AI」：接收选中节点摘要，打开面板并作为下一条消息的上下文。
  useEffect(() => {
    const onCanvasContext = (ev: Event) => {
      const detail = (ev as CustomEvent<CanvasContextDetail>).detail
      if (!detail || typeof detail !== 'object') return
      setCanvasCtx(detail)
      const pid = detail.project_id || detail.pid
      if (pid) setSelectedPid(pid)
      setOpen(true)
      window.setTimeout(() => textareaRef.current?.focus({ preventScroll: true }), 80)
      const picked = detail.selectedNodeIds?.length ?? 0
      toast(picked ? `已带入画布：选中 ${picked} 个节点` : '已带入整个画布上下文', {
        tone: 'info',
        detail: '可直接描述要 AI 在画布上做什么；助手会用 mw_canvas_* 工具操作。',
      })
    }
    window.addEventListener('manju:canvas-context', onCanvasContext as EventListener)
    return () => window.removeEventListener('manju:canvas-context', onCanvasContext as EventListener)
  }, [toast])

  // 离开画布页或切换项目时清掉画布上下文，避免把旧画布内容发给别的项目。
  useEffect(() => {
    if (route.segments[2] !== 'canvas') setCanvasCtx(null)
  }, [route.path])

  useEffect(() => {
    if (!canvasCtx) return
    const pid = canvasCtx.project_id || canvasCtx.pid
    if (selectedPid && pid && pid !== selectedPid) setCanvasCtx(null)
  }, [selectedPid, canvasCtx])

  // 刷新画布页时从 localStorage 恢复最近一次「问 AI」摘要（仅同项目）。
  useEffect(() => {
    if (route.segments[2] !== 'canvas' || !routePid) return
    try {
      const raw = window.localStorage.getItem('manju.canvas.context')
      if (!raw) return
      const detail = JSON.parse(raw) as CanvasContextDetail
      if ((detail.project_id || detail.pid) === routePid) setCanvasCtx(detail)
    } catch {
      /* 损坏的 localStorage 直接忽略 */
    }
  }, [routePid, route.path])

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  useEffect(() => {
    return () => {
      resumeTokenRef.current += 1
    }
  }, [])

  // 打开面板时聚焦面板本身，避免在移动端直接弹出键盘；关闭后焦点回到入口按钮。
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => panelRef.current?.focus({ preventScroll: true }), 30)
    return () => window.clearTimeout(timer)
  }, [open])

  /* ----------------------------------------------------------- 派生状态 */
  const currentProject = useMemo(() => projects.find((p) => p.id === selectedPid) ?? null, [projects, selectedPid])

  const projectOptions = useMemo(() => {
    const opts: { value: string; label: string }[] = [{ value: '', label: '不指定项目' }]
    for (const p of projects) {
      const suffix = `${p.content_rating === 'adult' ? ' · 18+' : ''}${p.status === 'done' ? ' · 已完成' : ''}`
      opts.push({ value: p.id, label: `${p.title}${suffix}` })
    }
    if (selectedPid && !projects.some((p) => p.id === selectedPid)) {
      opts.push({ value: selectedPid, label: `${selectedPid}（未在项目列表）` })
    }
    return opts
  }, [projects, selectedPid])

  const contextText = useMemo(() => {
    if (!selectedPid) return ''
    return currentProject?.title ?? selectedPid
  }, [selectedPid, currentProject])

  const canvasNodeCount = canvasCtx ? (canvasCtx.nodeIds?.length ?? canvasCtx.nodes?.length ?? 0) : 0
  const canvasSelectedCount = canvasCtx?.selectedNodeIds?.length ?? 0

  const contextHint = useMemo(
    () =>
      `发送时附带 page=${route.path}${selectedPid ? `、project_id=${selectedPid}、project_title=${contextText}` : ''}` +
      (canvasCtx
        ? `、canvas（${canvasNodeCount} 个节点${canvasSelectedCount ? `，选中 ${canvasSelectedCount} 个` : ''}；节点详情由助手用 mw_canvas_get 读取）`
        : ''),
    [route.path, selectedPid, contextText, canvasCtx, canvasNodeCount, canvasSelectedCount],
  )

  const isRunning = runStatus === 'running'
  const dshConnected = Boolean(dsh?.connected)
  const dshReady = dshConnected && dsh?.assistant !== false
  const openDshUrl = assistantDshUrl(dsh)

  const dshOfflineTitle = dshConnected ? '助手通道未就绪' : 'DSH 未连接'
  const dshOfflineMessage =
    (typeof dsh?.error === 'string' && dsh.error.trim()) ||
    (dshConnected ? 'DSH 已连接，但 AI 助手会话尚未就绪。' : '无法连接到 DSH Agent（默认 http://127.0.0.1:50747）。')
  const dshOfflineFix = dshConnected
    ? '请在 DSH 中启用或打开 AI 助手会话（dsh-manju-workbench 插件），再点「重新连接」。'
    : '请启动 DSH 桌面端，确认 dsh-manju-workbench 插件已启用，再点「重新连接」。'

  const hasRunningAssistant = messages.some((m) => m.role === 'assistant' && m.status === 'running')
  // input-required 时后端仍可能保持 running=true，因此按「后端仍在忙」处理。
  const activeRunning = isRunning || hasRunningAssistant
  const backendBusy = activeRunning || runStatus === 'input-required'
  const hasContent = messages.length > 0 || pendingUser !== null || isRunning || sending
  const hasErrorMsg = messages.some((m) => m.status === 'error' || Boolean(m.error))
  const showTurnError = runStatus === 'error' && Boolean(turnError) && !hasErrorMsg
  const canRetry = !sending && !backendBusy && dshReady && !loading && !resetting
  const canSend = !loading && !sending && !backendBusy && !resetting && dshReady && input.trim().length > 0

  const inlineQuestionActive = pendingQuestions.some(
    (batch) => batch.status === 'pending' || batch.status === 'continued',
  )
  const showLoadError = !loading && Boolean(loadError)
  const showOffline = !loading && !dshReady && (!loadError || Boolean(dsh))
  const showInputBanner = !loading && runStatus === 'input-required' && !inlineQuestionActive
  const showPollBanner = !loading && Boolean(pollError)
  const hasBanners = showLoadError || showOffline || showInputBanner || showPollBanner || showTurnError || Boolean(sendError)

  const composerPlaceholder = loading
    ? '正在连接 AI 助手…'
    : !dshReady
      ? 'DSH 未连接：请启动 DSH 或刷新连接；仍可先输入草稿'
      : inlineQuestionActive
        ? '请先回答上方的问题；提交后助手会自动继续'
        : runStatus === 'input-required'
          ? '请先在 DSH 中完成审批 / 回答，再点上方「我已处理，继续」…'
          : activeRunning
            ? '助手执行中… 完成后发送下一条'
            : '描述你想让助手分析什么，例如：只读检查当前项目还缺什么…'

  const dshBadge =
    loading && !dsh ? (
      <Badge tone="info" size="sm">
        <Icon name="loader" size={11} className="spin" /> 检测中
      </Badge>
    ) : dshReady ? (
      <Badge tone="success" size="sm" dot title={`DSH 在线 · ${dsh?.url ?? openDshUrl}`}>
        DSH 在线
      </Badge>
    ) : dshConnected ? (
      <Badge tone="warn" size="sm" dot title={dsh?.error || 'DSH 已连接，但助手通道未就绪'}>
        助手未就绪
      </Badge>
    ) : (
      <Badge tone="danger" size="sm" dot title={dsh?.error || 'DSH 未连接'}>
        DSH 离线
      </Badge>
    )

  /* ----------------------------------------------------------- 数据同步 */
  const applyTurn = useCallback((res: AssistantTurnResponse) => {
    if (res.conversation_id !== undefined) setConversationId(res.conversation_id ?? null)
    if (res.conversation_title !== undefined) setConversationTitle(res.conversation_title || '新对话')
    if (Array.isArray(res.conversations)) setConversations(res.conversations)
    if (res.session_id !== undefined) setSessionId(res.session_id)
    if (Array.isArray(res.messages)) setMessages(res.messages)
    if (res.dsh) setDsh(res.dsh)
    const status = res.status
    if (status === 'idle' || status === 'running' || status === 'input-required' || status === 'error') {
      setRunStatus(status)
    } else if (res.running === true) {
      setRunStatus('running')
    } else {
      setRunStatus('idle')
    }
    const nextPending = Array.isArray(res.pending_input)
      ? res.pending_input.filter((x): x is string => typeof x === 'string')
      : []
    setPendingInput(nextPending)
    if (Array.isArray(res.pending_questions)) {
      setPendingQuestions(res.pending_questions)
    } else if (status === 'idle' || status === 'error') {
      setPendingQuestions([])
    }
    setTurnError(status === 'error' ? res.error?.trim() || '助手执行失败，未返回具体原因' : null)
    setPollError(null)
  }, [])

  const loadConversations = useCallback(async () => {
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const res = await getAssistantConversations()
      setConversations(Array.isArray(res.items) ? res.items : [])
      if (!conversationIdRef.current && res.active_id) setConversationId(res.active_id)
    } catch (e) {
      setHistoryError(errorText(e))
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const loadAll = useCallback(
    async (manual: boolean) => {
      if (loadingRef.current) return
      loadingRef.current = true
      if (manual) setRefreshing(true)
      else setLoading(true)
      setLoadError(null)
      setPollError(null)
      // 刷新以快照为准：取消尚未结束的「我已处理，继续」短轮询。
      resumeTokenRef.current += 1
      setResuming(false)
      const epoch = epochRef.current
      try {
        const [stRes, msgRes] = await Promise.allSettled([getAssistantStatus(), getAssistantMessages()])
        if (epochRef.current !== epoch) return
        const st: AssistantStatus | null = stRes.status === 'fulfilled' ? stRes.value : null
        const msg: AssistantMessagesResponse | null = msgRes.status === 'fulfilled' ? msgRes.value : null
        if (!st && !msg) {
          throw msgRes.status === 'rejected'
            ? msgRes.reason
            : stRes.status === 'rejected'
              ? stRes.reason
              : new Error('助手接口无响应')
        }
        let snapshotStatus: AssistantRunStatus = 'idle'
        let snapshotPending: string[] = []
        let snapshotQuestions: AssistantPendingQuestion[] = []
        let snapshotError: string | null = null
        if (msg) {
          if (msg.dsh) setDsh(msg.dsh)
          else if (st?.dsh) setDsh(st.dsh)
          setSessionId(msg.session_id ?? st?.session_id ?? null)
          setConversationId(msg.conversation_id ?? st?.conversation_id ?? null)
          setConversationTitle(msg.conversation_title || st?.conversation_title || '新对话')
          const msgs = Array.isArray(msg.messages) ? msg.messages : []
          setMessages(msgs)
          const running = Boolean(msg.running ?? st?.running ?? false)
          const declared = msg.status ?? st?.status
          if (declared === 'idle' || declared === 'running' || declared === 'input-required' || declared === 'error') {
            snapshotStatus = declared
          } else if (running) {
            snapshotStatus = 'running'
          } else {
            const last = [...msgs].reverse().find((m) => m.role !== 'user')
            snapshotStatus = last?.status === 'error' ? 'error' : 'idle'
          }
          snapshotPending = Array.isArray(msg.pending_input)
            ? msg.pending_input.filter((x): x is string => typeof x === 'string')
            : Array.isArray(st?.pending_input)
              ? st.pending_input
              : []
          snapshotQuestions = Array.isArray(msg.pending_questions)
            ? msg.pending_questions
            : Array.isArray(st?.pending_questions)
              ? st.pending_questions
              : []
          snapshotError =
            (typeof msg.error === 'string' && msg.error.trim()) ||
            (typeof st?.error === 'string' && st.error.trim()) ||
            null
        } else if (st) {
          if (st.dsh) setDsh(st.dsh)
          setSessionId(st.session_id ?? null)
          setConversationId(st.conversation_id ?? null)
          setConversationTitle(st.conversation_title || '新对话')
          const declared = st.status
          if (declared === 'idle' || declared === 'running' || declared === 'input-required' || declared === 'error') {
            snapshotStatus = declared
          } else {
            snapshotStatus = st.running ? 'running' : 'idle'
          }
          snapshotPending = Array.isArray(st.pending_input)
            ? st.pending_input.filter((x): x is string => typeof x === 'string')
            : []
          snapshotQuestions = Array.isArray(st.pending_questions) ? st.pending_questions : []
          snapshotError = (typeof st.error === 'string' && st.error.trim()) || null
        }
        setRunStatus(snapshotStatus)
        setPendingInput(snapshotPending)
        setPendingQuestions(snapshotQuestions)
        setTurnError(snapshotStatus === 'error' ? snapshotError || '助手执行失败，未返回具体原因' : null)
        if (!msg && msgRes.status === 'rejected') setLoadError(toApiError(msgRes.reason))
        if (snapshotStatus === 'running') setPollNonce((n) => n + 1)
      } catch (e) {
        setLoadError(toApiError(e))
      } finally {
        loadingRef.current = false
        setLoading(false)
        setRefreshing(false)
      }
    },
    [applyTurn],
  )

  // 每次打开面板同步一次（仅一次请求，不是轮询）。
  useEffect(() => {
    if (!open) return
    void loadAll(false)
  }, [open, loadAll])

  // 会话历史弹窗打开时刷新列表；一轮（runStatus 变化）结束后也刷新预览。
  useEffect(() => {
    if (!historyOpen) return
    void loadConversations()
    const timer = window.setInterval(() => void loadConversations(), 3500)
    return () => window.clearInterval(timer)
  }, [historyOpen, runStatus, loadConversations])

  /* -------------------------------------------------------------- 轮询 */
  useEffect(() => {
    if (!open || runStatus !== 'running') return
    let cancelled = false
    let timer: number | undefined
    let failures = 0
    const tick = async () => {
      const epoch = epochRef.current
      try {
        const turn = await pollAssistant({
          session_id: sessionIdRef.current ?? undefined,
          conversation_id: conversationIdRef.current ?? undefined,
          wait_ms: 0,
        })
        if (cancelled || !openRef.current || epochRef.current !== epoch) return
        failures = 0
        setPollError(null)
        applyTurn(turn)
        if (turn.status === 'running' || turn.running === true) {
          timer = window.setTimeout(() => {
            void tick()
          }, POLL_INTERVAL_MS)
        }
      } catch (e) {
        if (cancelled || !openRef.current || epochRef.current !== epoch) return
        failures += 1
        if (failures >= MAX_POLL_FAILURES) {
          setPollError(toApiError(e))
        }
        // Keep retrying after a transient failure instead of freezing the panel.
        const delay = failures >= MAX_POLL_FAILURES ? 5000 : POLL_INTERVAL_MS
        timer = window.setTimeout(() => {
          void tick()
        }, delay)
      }
    }
    timer = window.setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [open, runStatus, pollNonce, applyTurn])

  /* --------------------------------------------------------- 自动滚动 */
  useEffect(() => {
    if (!open) return
    const el = streamRef.current
    if (!el) return
    if (!hasContent && !loading) {
      el.scrollTop = 0
      forceScrollRef.current = false
      stickRef.current = true
      setAtBottom(true)
      return
    }
    if (forceScrollRef.current || stickRef.current) {
      el.scrollTop = el.scrollHeight
      forceScrollRef.current = false
      stickRef.current = true
      setAtBottom(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hasContent, loading, messages, pendingUser, isRunning, runStatus, pendingInput, loadError, dshReady, pollError, sendError, turnError])

  const handleStreamScroll = () => {
    const el = streamRef.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64
    stickRef.current = near
    setAtBottom(near)
  }

  const scrollToBottom = (smooth: boolean) => {
    const el = streamRef.current
    if (!el) return
    stickRef.current = true
    setAtBottom(true)
    try {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    } catch {
      el.scrollTop = el.scrollHeight
    }
  }

  /* --------------------------------------------------- 输入框自适应高度 */
  useEffect(() => {
    if (!open) return
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(Math.max(el.scrollHeight, 44), 144)
    el.style.height = `${next}px`
  }, [input, open])

  /* -------------------------------------------------------------- 事件 */
  const closePanel = useCallback(() => {
    setOpen(false)
    setResetOpen(false)
    resumeTokenRef.current += 1
    setResuming(false)
    window.requestAnimationFrame(() => fabRef.current?.focus({ preventScroll: true }))
  }, [])

  // Esc 关闭；Modal（含引用选择器）打开时由 Modal 自己处理 Esc。
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || resetOpen || knowledgePickerOpen) return
      e.stopPropagation()
      closePanel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, resetOpen, knowledgePickerOpen, closePanel])

  const togglePanel = () => {
    if (open) closePanel()
    else setOpen(true)
  }

  const openFullPage = () => {
    setOpen(false)
    resumeTokenRef.current += 1
    setResuming(false)
    navigate('/assistant')
  }

  const requestCloseReset = useCallback(() => {
    if (!resetting) setResetOpen(false)
  }, [resetting])

  /* ----------------------------------------------------------- 发送消息 */
  const buildContext = (): AssistantChatContext => {
    const ctx: AssistantChatContext = { page: route.path || '/' }
    if (selectedPid) {
      ctx.project_id = selectedPid
      ctx.project_title = currentProject?.title ?? selectedPid
    }
    if (route.segments[0] === 'p' && route.segments[2] === 'video') {
      const segIdx = Number(route.query.get('seg') || '0') || 0
      if (segIdx > 0) {
        ctx.video_ep = Number(route.query.get('ep') || 1) || 1
        ctx.video_segment_idx = segIdx
      }
    }
    if (canvasCtx) {
      const canvasPid = canvasCtx.project_id || canvasCtx.pid
      if (!selectedPid || !canvasPid || canvasPid === selectedPid) {
        const nodes = (canvasCtx.nodes ?? []).slice(0, 40).map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          ref_id: n.ref_id ?? null,
        }))
        ctx.canvas = {
          node_count: canvasNodeCount,
          edge_count: canvasCtx.edge_count ?? 0,
          selected_node_ids: canvasCtx.selectedNodeIds ?? [],
          nodes,
          hint: '以上是画布节点摘要；完整节点/连线/正文请用 mw_canvas_get 读取，修改用 mw_canvas_ops。',
        }
      }
    }
    return ctx
  }

  const sendMessage = async (raw: string, opts: { clearInput?: boolean; knowledge?: AssistantKnowledgeRef[] } = {}) => {
    const text = raw.trim()
    if (!text || sendingRef.current || backendBusy) return
    if (!dshReady) {
      toast('DSH 未连接，无法发送', { tone: 'warn', detail: dshOfflineMessage })
      return
    }
    // 引用技能/经验：默认取面板里当前选择；重试/重发时沿用原消息的引用摘要。
    const picked: AssistantKnowledgeRef[] = (opts.knowledge ?? knowledgeRefsRef.current)
      .slice(0, KNOWLEDGE_REF_MAX)
      .map((k) => ({ id: k.id, title: k.title, kind: k.kind, source: k.source }))
    sendingRef.current = true
    setSending(true)
    setSendError(null)
    setTurnError(null)
    setPollError(null)
    setPendingUser({ content: text, ts: new Date().toISOString(), refs: picked.length ? picked : undefined })
    forceScrollRef.current = true
    if (opts.clearInput) setInput('')
    const epoch = epochRef.current
    try {
      const res = await sendAssistantChat({
        message: text,
        context: buildContext(),
        knowledge_ids: picked.length ? picked.map((k) => k.id) : undefined,
        conversation_id: conversationIdRef.current ?? undefined,
        wait_ms: 0,
      })
      if (epochRef.current !== epoch) {
        setPendingUser(null)
        return
      }
      if (!Array.isArray(res.messages)) {
        // 容错：响应未带全量消息时保留本地用户消息，后续 poll 会覆盖为权威列表。
        const localUser: AssistantMessage = {
          id: `local-user-${Date.now()}`,
          role: 'user',
          content: text,
          ts: new Date().toISOString(),
          status: 'done',
          ...(picked.length ? { knowledge_refs: picked } : {}),
        }
        setMessages((prev) => [...prev, localUser])
      }
      applyTurn(res)
      setPendingUser(null)
      if (picked.length) {
        // 发送成功后清空引用选择；若发送期间用户又选了新的，则保留新的选择。
        const sentKey = picked.map((k) => k.id).join(',')
        setSelectedKnowledge((prev) => (prev.map((k) => k.id).join(',') === sentKey ? [] : prev))
      }
      if (res.status === 'error') toast('助手返回错误', { tone: 'danger', detail: res.error || '请查看对话中的错误信息' })
    } catch (e) {
      const err = toApiError(e)
      setPendingUser(null)
      setSendError({ error: err, message: text, knowledge: picked.length ? picked : undefined })
      // 发送失败：若输入框仍为空，把原文放回去，避免用户重打。
      if (opts.clearInput) setInput((cur) => (cur.trim() ? cur : text))
      toast('发送失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      // 发送失败常伴随 DSH / 后端状态变化：后台刷新一次连接状态。
      void getAssistantStatus()
        .then((st) => {
          if (st?.dsh) setDsh(st.dsh)
        })
        .catch(() => undefined)
      // 409：上一回合仍在运行（例如其他页面刚发过消息），重新同步会话状态。
      if (err.code === 'E_CONFLICT' || err.status === 409) void loadAll(true)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const handleSend = () => {
    const text = input.trim()
    if (!text || sendingRef.current || backendBusy || !dshReady) return
    void sendMessage(text, { clearInput: true })
  }

  const handleRetryLast = () => {
    if (!canRetry) {
      if (!dshReady) toast('DSH 未连接，无法重试', { tone: 'warn', detail: dshOfflineMessage })
      else if (backendBusy) toast('助手仍在执行，请先停止或等待完成', { tone: 'warn' })
      else if (sending) toast('消息发送中，请稍候', { tone: 'info' })
      return
    }
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.content.trim())
    if (lastUser) {
      void sendMessage(lastUser.content, { knowledge: lastUser.knowledge_refs ?? [] })
      return
    }
    if (input.trim()) {
      void sendMessage(input.trim(), { clearInput: true })
      return
    }
    toast('没有可重试的消息', { tone: 'warn', detail: '请输入内容后重新发送' })
  }

  const retryFromMessage = (index: number) => {
    if (!canRetry) {
      handleRetryLast()
      return
    }
    for (let i = Math.min(index, messages.length - 1); i >= 0; i -= 1) {
      const m = messages[i]
      if (m.role === 'user' && m.content.trim()) {
        void sendMessage(m.content, { knowledge: m.knowledge_refs ?? [] })
        return
      }
    }
    handleRetryLast()
  }

  const handleCancel = async () => {
    if (cancelling) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setCancelling(true)
    try {
      const res = await cancelAssistant(conversationIdRef.current ?? undefined)
      // 取消请求期间新起的 poll 结果也作废。
      epochRef.current += 1
      const cancelled = Boolean(res?.cancelled)
      if (cancelled) {
        toast('已请求停止助手', { tone: 'info', detail: '等待助手确认停止；状态会自动刷新' })
      } else {
        toast('已重置运行状态（DSH 未确认取消）', { tone: 'info' })
      }
      if (Array.isArray(res.messages) && res.status) {
        applyTurn({
          conversation_id: conversationIdRef.current ?? undefined,
          session_id: res.session_id ?? sessionIdRef.current,
          messages: res.messages,
          status: res.status,
          reply: res.reply,
          error: res.error ?? undefined,
          pending_input: res.pending_input,
          running: res.running,
          dsh: res.dsh,
        })
        if (res.status === 'running') setPollNonce((n) => n + 1)
      } else {
        // 旧后端 / 无快照：手动同步一次；若仍在运行则重启轮询循环。
        try {
          const turn = await pollAssistant({
            session_id: sessionIdRef.current ?? undefined,
            conversation_id: conversationIdRef.current ?? undefined,
            wait_ms: 0,
          })
          applyTurn(turn)
          if (turn.status === 'running') setPollNonce((n) => n + 1)
        } catch {
          if (runStatus === 'running') setPollNonce((n) => n + 1)
        }
      }
    } catch (e) {
      const err = toApiError(e)
      toast('停止失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      if (runStatus === 'running') setPollNonce((n) => n + 1)
    } finally {
      setCancelling(false)
    }
  }

  const cancelNow = () => {
    void handleCancel()
  }

  const retryPoll = () => {
    setPollError(null)
    if (runStatus === 'running') setPollNonce((n) => n + 1)
    else void loadAll(true)
  }

  /**
   * 「我已处理，继续」：/poll 会先入队一次恢复等待并立即返回当前状态，
   * 插件接单 / DSH 恢复执行需要几秒，这里短轮询直到离开 input-required。
   */
  const runResumePolling = async () => {
    const token = ++resumeTokenRef.current
    const epoch = epochRef.current
    setResuming(true)
    try {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, POLL_INTERVAL_MS)
        })
        if (resumeTokenRef.current !== token || epochRef.current !== epoch || !openRef.current) return
        let turn: AssistantTurnResponse
        try {
          turn = await pollAssistant({ session_id: sessionIdRef.current ?? undefined, wait_ms: 0 })
        } catch (e) {
          if (resumeTokenRef.current !== token || epochRef.current !== epoch) return
          const err = toApiError(e)
          toast('等待 DSH 响应失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
          return
        }
        if (resumeTokenRef.current !== token || epochRef.current !== epoch || !openRef.current) return
        applyTurn(turn)
        if (turn.status !== 'input-required') {
          if (turn.status === 'running') toast('助手已恢复执行', { tone: 'info' })
          else if (turn.status === 'error') toast('助手返回错误', { tone: 'danger', detail: turn.error || '请查看对话中的错误信息' })
          else toast('助手已完成', { tone: 'success' })
          return
        }
      }
      if (resumeTokenRef.current === token && openRef.current) {
        toast('仍在等待 DSH 审批 / 回答', { tone: 'warn', detail: '确认已在 DSH 中处理后，可再次点击「我已处理，继续」' })
      }
    } finally {
      if (resumeTokenRef.current === token) setResuming(false)
    }
  }

  const handleContinueInput = async () => {
    if (checkingInput || resuming) return
    const epoch = epochRef.current
    setCheckingInput(true)
    try {
      const turn = await pollAssistant({ session_id: sessionIdRef.current ?? undefined, wait_ms: 0 })
      if (epochRef.current !== epoch) return
      applyTurn(turn)
      if (turn.status === 'input-required') {
        // 已入队恢复请求；继续短轮询等待插件接单 / DSH 恢复。
        void runResumePolling()
        return
      }
      if (turn.status === 'running') toast('助手已恢复执行', { tone: 'info' })
      else if (turn.status === 'error') toast('助手返回错误', { tone: 'danger', detail: turn.error || '请查看对话中的错误信息' })
      else toast('已同步最新状态', { tone: 'success' })
    } catch (e) {
      const err = toApiError(e)
      toast('同步状态失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setCheckingInput(false)
    }
  }

  /* -------------------------------------------------------------- 新对话 */
  const doReset = async () => {
    if (resetting) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setResetting(true)
    try {
      const res = await createAssistantConversation()
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setResetOpen(false)
      setHistoryOpen(false)
      stickRef.current = true
      forceScrollRef.current = true
      setAtBottom(true)
      toast('已新建会话', { tone: 'success', detail: '旧会话已保留在「会话历史」中' })
    } catch (e) {
      const err = toApiError(e)
      toast('新建会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
      if (runStatus === 'running') setPollNonce((n) => n + 1)
    } finally {
      setResetting(false)
    }
  }

  const requestNewChat = () => {
    if (resetting || sending) return
    if (messages.length === 0 && !backendBusy && !pendingUser) {
      void doReset()
      return
    }
    setResetOpen(true)
  }

  const openHistory = () => {
    setHistoryOpen(true)
    void loadConversations()
  }

  const handleSelectConversation = async (id: string) => {
    if (historyBusy || resetting || sending) return
    epochRef.current += 1
    resumeTokenRef.current += 1
    setResuming(false)
    setHistoryBusy(true)
    try {
      const res = await selectAssistantConversation(id)
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setTurnError(null)
      setResetOpen(false)
      setHistoryOpen(false)
      stickRef.current = true
      forceScrollRef.current = true
      setAtBottom(true)
      toast('已切换会话', { tone: 'success', detail: res.conversation_title || '历史会话' })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('切换会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setHistoryBusy(false)
    }
  }

  const handleDeleteConversation = async (id: string) => {
    if (historyBusy) return
    epochRef.current += 1
    setHistoryBusy(true)
    try {
      const res = await deleteAssistantConversation(id)
      epochRef.current += 1
      applyTurn(res)
      setPendingUser(null)
      setSendError(null)
      setPollError(null)
      setTurnError(null)
      toast('会话已删除', { tone: 'success', detail: res.conversation_title ? `当前：${res.conversation_title}` : '' })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('删除会话失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setHistoryBusy(false)
    }
  }

  const handleRefresh = () => {
    void loadAll(true)
    void assistantModels.refresh(false)
  }

  /** 从 DSH 会话重新拉取完整历史（含 DSH 桌面端直接发送的消息/回复）。 */
  const handleSyncDsh = async () => {
    if (dshSyncing || loading || backendBusy) return
    if (!sessionIdRef.current) {
      toast('当前会话尚未关联 DSH 会话', { tone: 'warn', detail: '打开完整助手页面，从「DSH 历史」导入一个 DSH 会话' })
      return
    }
    setDshSyncing(true)
    try {
      const res = await syncAssistantDsh({ conversation_id: conversationIdRef.current ?? undefined })
      applyTurn(res)
      toast('已同步 DSH 历史', {
        tone: 'success',
        detail: `${res.conversation_title || '当前会话'} · ${res.messages?.length ?? 0} 条消息`,
      })
      if (res.status === 'running') setPollNonce((n) => n + 1)
    } catch (e) {
      const err = toApiError(e)
      toast('同步 DSH 历史失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setDshSyncing(false)
    }
  }

  const runSelfCheck = async () => {
    if (selfCheckLoading) return
    setSelfCheckLoading(true)
    try {
      const res = await checkHealth()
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
      const err = toApiError(e)
      toast('程序性自检请求失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setSelfCheckLoading(false)
    }
  }

  /* ------------------------------------------------------------ 快捷指令 */
  const fillQuick = (cmd: QuickCommand) => {
    if (cmd.needsProject && !selectedPid) {
      toast('请先选择当前项目', { tone: 'warn', detail: '项目相关指令需要先在上方「当前项目」中选择一个项目' })
      return
    }
    setInput(cmd.prompt)
    window.requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const len = el.value.length
      try {
        el.setSelectionRange(len, len)
      } catch {
        /* ignore */
      }
    })
  }

  const onComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing || composingRef.current) return
    e.preventDefault()
    handleSend()
  }

  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const rect = panelRef.current?.getBoundingClientRect()
    const startW = rect?.width ?? panelSize.width
    const startH = rect?.height ?? panelSize.height
    const startX = e.clientX
    const startY = e.clientY
    const maxW = Math.max(320, window.innerWidth - 32)
    const maxH = Math.max(360, (rect?.bottom ?? window.innerHeight) - 8)
    let next = { width: startW, height: startH }
    const onMove = (ev: PointerEvent) => {
      const width = Math.min(maxW, Math.max(320, startW - (ev.clientX - startX)))
      const height = Math.min(maxH, Math.max(360, startH - (ev.clientY - startY)))
      next = { width: Math.round(width), height: Math.round(height) }
      setPanelSize(next)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.classList.remove('fa-resizing')
      try {
        window.localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify(next))
      } catch {
        /* localStorage 不可用时仅本次生效 */
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    document.body.classList.add('fa-resizing')
  }

  const resetPanelSize = () => {
    setPanelSize(DEFAULT_PANEL_SIZE)
    try {
      window.localStorage.removeItem(PANEL_SIZE_KEY)
    } catch {
      /* localStorage 不可用时仅本次生效 */
    }
  }

  const panelStyle = useMemo(
    () =>
      ({
        '--fa-w': `${panelSize.width}px`,
        '--fa-h': `${panelSize.height}px`,
      }) as CSSProperties,
    [panelSize],
  )

  /* ---------------------------------------------------------------- 渲染 */
  return (
    <>
      <button
        ref={fabRef}
        type="button"
        className={cls('fa-fab', open && 'is-open')}
        onClick={togglePanel}
        aria-label={open ? '关闭 AI 助手悬浮面板' : '打开 AI 助手（分析与计划）'}
        aria-expanded={open}
        aria-controls={open ? 'fa-panel' : undefined}
        title={open ? '关闭 AI 助手面板（Esc）' : 'AI 助手：分析与计划（不代跑生产）'}
      >
        <span className="fa-fab__mark" aria-hidden="true">
          <Icon name="sparkles" size={19} />
        </span>
        <span className="fa-fab__label">AI 助手</span>
      </button>

      {open ? (
        <section
          id="fa-panel"
          ref={panelRef}
          className="fa-panel"
          style={panelStyle}
          role="dialog"
          aria-label="AI 助手"
          aria-modal="false"
          tabIndex={-1}
        >
          <div
            className="fa-resize"
            role="separator"
            aria-label="拖拽左上角调整助手面板大小；双击恢复默认大小"
            aria-orientation="horizontal"
            title="拖动左上角调整面板大小；双击恢复默认大小"
            onPointerDown={onResizeStart}
            onDoubleClick={resetPanelSize}
          >
            <span className="modal__resize-grip" aria-hidden="true" />
          </div>
          <header className="fa-head">
            <div className="fa-brand">
              <span className="fa-mark" aria-hidden="true">
                <Icon name="sparkles" size={18} />
              </span>
              <div className="fa-titles">
                <div className="fa-title">
                  AI 助手
                  {dshBadge}
                </div>
                <div className="fa-sub">{conversationTitle || '新对话'} · 由 DSH Agent 执行</div>
              </div>
            </div>
            <div className="fa-actions">
              <IconButton
                icon="history"
                label="会话历史"
                size="sm"
                onClick={openHistory}
                disabled={loading || resetting}
              />
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                onClick={requestNewChat}
                disabled={resetting || sending || loading}
                title="新建会话（旧会话保留在历史中）"
                aria-label="新对话"
              >
                新对话
              </Button>
              <IconButton
                icon="shield"
                label="程序性连接自检（不发起对话）"
                size="sm"
                onClick={() => void runSelfCheck()}
                disabled={loading || refreshing || selfCheckLoading}
              />
              <IconButton
                icon="server"
                label="同步 DSH 历史（含 DSH 桌面端直接发送的消息与回复）"
                size="sm"
                onClick={() => void handleSyncDsh()}
                disabled={loading || refreshing || dshSyncing || backendBusy}
              />
              <IconButton
                icon="refresh"
                label="刷新连接与对话"
                size="sm"
                onClick={handleRefresh}
                disabled={loading || refreshing}
              />
              <IconButton icon="maximize" label="打开完整助手页面" size="sm" onClick={openFullPage} />
              <IconButton icon="x" label="关闭 AI 助手（Esc）" size="sm" onClick={closePanel} />
            </div>
          </header>

          <div
            className="fa-caps"
            title="助手通过 DSH Agent 调用 mw_* 工具做分析与计划；生产/成片/交付只能由你在平台页面手动执行"
          >
            <span className="fa-caps__label">
              <Icon name="zap" size={12} /> 分析与计划
            </span>
            <span className="fa-caps__list">项目 / 剧本 / 提示词 / 方案建议 / 工作流配置</span>
            <span className="fa-caps__note">生产由你在平台执行</span>
          </div>

          <div className="fa-context">
            <span className="assistant-context__label">
              <Icon name="folder" size={13} /> 当前项目
            </span>
            <Select
              options={projectOptions}
              value={selectedPid}
              onChange={setSelectedPid}
              size="sm"
              aria-label="当前项目上下文"
              wrapperClassName="fa-select"
            />
            <span
              className={cls('assistant-context__chip', !selectedPid && 'assistant-context__chip--none')}
              title={contextHint}
            >
              <Icon name="link" size={12} />
              {selectedPid ? `上下文：${contextText}` : '上下文：不指定项目'}
              {canvasCtx
                ? ` · 画布 ${canvasNodeCount} 节点${canvasSelectedCount ? ` / 选中 ${canvasSelectedCount}` : ''}`
                : ''}
            </span>
            {canvasCtx ? (
              <button
                type="button"
                className="assistant-textbtn"
                title="不再附带画布节点摘要"
                onClick={() => {
                  setCanvasCtx(null)
                  try {
                    window.localStorage.removeItem('manju.canvas.context')
                  } catch {
                    /* ignore */
                  }
                }}
              >
                清除画布
              </button>
            ) : null}
          </div>

          <div className="fa-modelbar" role="group" aria-label="助手模型">
            <span className="fa-modelbar__label">
              <Icon name="cpu" size={12} /> 模型
            </span>
            {assistantModels.error && !assistantModels.catalog ? (
              <>
                <span className="fa-modelbar__note fa-modelbar__note--error" title={assistantModels.error}>
                  模型目录不可用
                </span>
                <button type="button" className="assistant-textbtn" onClick={() => void assistantModels.refresh(true)}>
                  重试
                </button>
              </>
            ) : assistantModels.catalog && !assistantModels.catalog.dsh.connected ? (
              <>
                <AssistantModelSelect
                  catalog={assistantModels.catalog}
                  loading={assistantModels.loading}
                  saving={assistantModels.saving}
                  disabled
                  wrapperClassName="fa-model-select"
                  onChange={(value) => void assistantModels.select(value)}
                  onEffortChange={(value) => void assistantModels.selectEffort(value)}
                />
                <span className="fa-modelbar__note" title={assistantModels.catalog.dsh.error || 'DSH 未连接'}>
                  DSH 离线，暂不可切换
                </span>
              </>
            ) : assistantModels.catalog &&
              assistantModels.catalog.models.length === 0 &&
              !assistantModels.catalog.selected_model ? (
              <span className="fa-modelbar__note">DSH 未提供模型目录，使用默认模型</span>
            ) : (
              <>
                <AssistantModelSelect
                  catalog={assistantModels.catalog}
                  loading={assistantModels.loading}
                  saving={assistantModels.saving}
                  disabled={!dshReady}
                  wrapperClassName="fa-model-select"
                  ariaLabel="AI 助手模型（下一条消息生效）"
                  onChange={(value) => void assistantModels.select(value)}
                  onEffortChange={(value) => void assistantModels.selectEffort(value)}
                />
                <span className="fa-modelbar__hint">
                  {assistantModels.saving
                    ? '保存中…'
                    : assistantModels.loading && !assistantModels.catalog
                      ? '加载中…'
                      : '下一条消息生效'}
                </span>
              </>
            )}
            {assistantModels.error && assistantModels.catalog ? (
              <span className="fa-modelbar__note fa-modelbar__note--error" title={assistantModels.error}>
                操作失败
              </span>
            ) : null}
          </div>

          {hasBanners ? (
            <div className="fa-banners">
              {showLoadError && loadError ? (
                <InlineNote tone="danger" icon="alertTriangle">
                  <div className="assistant-banner__title">无法连接 AI 助手后端</div>
                  <div className="assistant-banner__text">
                    {loadError.code}：{loadError.message}
                  </div>
                  {loadError.fix ? <div className="assistant-banner__text fa-banner-fix">{loadError.fix}</div> : null}
                  <div className="assistant-banner__actions">
                    <Button size="sm" variant="secondary" icon="refresh" onClick={handleRefresh} loading={refreshing}>
                      重新连接
                    </Button>
                    <OpenDshLink href={openDshUrl} />
                  </div>
                </InlineNote>
              ) : null}
              {showOffline ? (
                <InlineNote tone={dshConnected ? 'warn' : 'danger'} icon="alertTriangle">
                  <div className="assistant-banner__title">{dshOfflineTitle}</div>
                  <div className="assistant-banner__text">{dshOfflineMessage}</div>
                  <div className="assistant-banner__text fa-banner-fix">{dshOfflineFix}</div>
                  <div className="assistant-banner__actions">
                    <Button size="sm" variant="secondary" icon="refresh" onClick={handleRefresh} loading={refreshing}>
                      重新连接
                    </Button>
                    <OpenDshLink href={openDshUrl} />
                  </div>
                </InlineNote>
              ) : null}
              {showInputBanner ? (
                <InlineNote tone="warn" icon="alert">
                  <div className="assistant-banner__title">需要到 DSH 中审批 / 回答后才能继续</div>
                  {pendingInput.length > 0 ? (
                    <div className="assistant-banner__pending">
                      待处理：
                      {pendingInput.map((p) => (
                        <span key={p} className="assistant-pending-chip">
                          {p}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="assistant-banner__text">
                    {resuming
                      ? '已请求继续，正在等待 DSH 响应…（最多约 24 秒；若仍在等待，可稍后再次点击）'
                      : '请在 DSH 中完成审批或回答，然后点击「我已处理，继续」。'}
                  </div>
                  <div className="assistant-banner__actions">
                    <OpenDshLink href={openDshUrl} />
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="refresh"
                      onClick={() => void handleContinueInput()}
                      loading={checkingInput || resuming}
                    >
                      {resuming ? '等待 DSH 响应…' : '我已处理，继续'}
                    </Button>
                    <Button size="sm" variant="ghost" icon="x" onClick={cancelNow} loading={cancelling}>
                      停止任务
                    </Button>
                  </div>
                </InlineNote>
              ) : null}
              {showTurnError ? (
                <InlineNote tone="danger" icon="alertTriangle">
                  <div className="assistant-banner__title">助手执行失败</div>
                  <div className="assistant-banner__text">{turnError}</div>
                  <div className="assistant-banner__actions">
                    <Button size="sm" variant="secondary" icon="refresh" onClick={handleRetryLast} disabled={!canRetry}>
                      重试上一条
                    </Button>
                  </div>
                </InlineNote>
              ) : null}
              {showPollBanner && pollError ? (
                <InlineNote tone="danger" icon="alertTriangle">
                  <div className="assistant-banner__title">状态轮询暂时中断（{pollError.code}）</div>
                  <div className="assistant-banner__text">{pollError.message}。助手可能仍在执行，正在自动重试。</div>
                  <div className="assistant-banner__actions">
                    <Button size="sm" variant="secondary" icon="refresh" onClick={retryPoll}>
                      继续轮询
                    </Button>
                    <Button size="sm" variant="ghost" icon="refresh" onClick={handleRefresh} loading={refreshing}>
                      刷新连接
                    </Button>
                    {backendBusy ? (
                      <Button size="sm" variant="ghost" icon="x" onClick={cancelNow} loading={cancelling}>
                        停止
                      </Button>
                    ) : null}
                  </div>
                </InlineNote>
              ) : null}
              {sendError ? (
                <InlineNote tone="danger" icon="alertTriangle">
                  <div className="assistant-banner__title">发送失败</div>
                  <div className="assistant-banner__text">
                    {sendError.error.code}：{sendError.error.message}
                  </div>
                  <div className="assistant-banner__actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="refresh"
                      onClick={() => void sendMessage(sendError.message, { knowledge: sendError.knowledge ?? [] })}
                      disabled={!dshReady || backendBusy}
                    >
                      重试发送
                    </Button>
                    <Button size="sm" variant="ghost" icon="x" onClick={() => setSendError(null)}>
                      关闭
                    </Button>
                  </div>
                </InlineNote>
              ) : null}
            </div>
          ) : null}

          <div className="fa-stream-wrap">
            <div
              ref={streamRef}
              className="assistant-stream fa-stream"
              role="log"
              aria-live="polite"
              aria-relevant="additions text"
              aria-label="对话消息"
              aria-busy={isRunning || sending}
              tabIndex={0}
              onScroll={handleStreamScroll}
            >
              {loading && messages.length === 0 ? (
                <div className="fa-loading">
                  <Spinner size={16} label="正在同步对话" />
                  <span>正在同步对话…</span>
                </div>
              ) : hasContent ? (
                <>
                  {messages.map((m, i) => (
                    <MessageBubble
                      key={m.id || `${m.role}-${i}`}
                      msg={m}
                      onRetry={() => retryFromMessage(i)}
                      retryDisabled={!canRetry}
                      onCancel={activeRunning ? cancelNow : undefined}
                      cancelling={cancelling}
                      waitingInput={runStatus === 'input-required' && !inlineQuestionActive}
                      defaultProcessOpen={i === messages.length - 1}
                    />
                  ))}
                  {pendingUser ? (
                    <div className="assistant-msg assistant-msg--user assistant-msg--pending">
                      <span className="assistant-msg__avatar assistant-msg__avatar--user" aria-hidden="true">
                        <Icon name="user" size={15} />
                      </span>
                      <div className="assistant-msg__main">
                        <div className="assistant-msg__meta">
                          <span className="assistant-msg__name">我</span>
                          <span className="assistant-msg__state">
                            <Icon name="loader" size={11} className="spin" /> 发送中…
                          </span>
                        </div>
                        <div className="assistant-msg__bubble">
                          {pendingUser.content}
                          {pendingUser.refs?.length ? (
                            <div className="kp-msg-refs">
                              <KnowledgeRefChips refs={pendingUser.refs} className="kp-chips--msg" />
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  ) : null}
                  {isRunning && !hasRunningAssistant ? (
                    <MessageBubble
                      msg={{ id: 'floating-running', role: 'assistant', content: '', ts: '', status: 'running' }}
                      onRetry={handleRetryLast}
                      retryDisabled={!canRetry}
                      onCancel={activeRunning ? cancelNow : undefined}
                      cancelling={cancelling}
                      waitingInput={false}
                    />
                  ) : null}
                </>
              ) : (
                <div className="fa-welcome">
                  <span className="fa-welcome-art" aria-hidden="true">
                    <Icon name="sparkles" size={22} />
                  </span>
                  <h2 className="fa-welcome-title">分析与计划助手</h2>
                  <p className="fa-welcome-desc">
                    用一句话说明目标，助手通过 DSH 调用 <code>mw_*</code> 工具做只读查询、建项目、写剧本与提示词、方案与配置建议。
                    资产 / 关键帧 / 视频 / 成片 / 交付的生产与删除由你在平台页面手动执行。
                  </p>
                  <div className="fa-welcome-hint">
                    <Icon name="info" size={12} /> AI 不会代跑生产，也不绕过你在平台上的审核；18+ 内容需先完成年龄确认。
                  </div>
                </div>
              )}
            </div>
            {!atBottom && !loading ? (
              <button type="button" className="assistant-jump fa-jump" onClick={() => scrollToBottom(true)} aria-label="滚动到最新消息">
                <Icon name="chevronDown" size={13} /> 回到底部
              </button>
            ) : null}
          </div>

          <PendingQuestions
            batches={pendingQuestions}
            conversationId={conversationId}
            disabled={!dshReady || loading}
            compact
            onTurn={applyTurn}
            onError={(message) => toast('提交回答失败', { tone: 'danger', detail: message })}
          />

          <div className="fa-quick" role="group" aria-label="快捷指令">
            <div className="assistant-quick__list">
              {QUICK_COMMANDS.map((cmd) => {
                const disabled = Boolean(cmd.needsProject) && !selectedPid
                return (
                  <button
                    key={cmd.key}
                    type="button"
                    className="assistant-quick__chip"
                    onClick={() => fillQuick(cmd)}
                    disabled={disabled}
                    title={disabled ? '请先在上方选择当前项目' : `点击填入：${cmd.prompt}`}
                  >
                    <Icon name={cmd.icon} size={13} />
                    <span>{cmd.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="fa-composer">
            {selectedKnowledge.length ? (
              <div className="kp-composer-refs">
                <span className="kp-composer-refs__label">
                  <Icon name="book" size={12} /> 引用
                </span>
                <KnowledgeRefChips
                  refs={selectedKnowledge}
                  onRemove={(id) => setSelectedKnowledge((prev) => prev.filter((k) => k.id !== id))}
                />
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              className="input fa-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onComposerKeyDown}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              placeholder={composerPlaceholder}
              aria-label="输入给 AI 助手的消息"
              aria-describedby="fa-composer-hint"
              rows={1}
              maxLength={20000}
              disabled={loading}
              spellCheck={false}
            />
            <div className="fa-composer-bar">
              <span id="fa-composer-hint" className="assistant-composer__hint">
                <Kbd>Enter</Kbd> 发送 · <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> 换行
              </span>
              <div className="assistant-composer__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  icon="book"
                  onClick={() => setKnowledgePickerOpen(true)}
                  disabled={loading || resetting}
                  title="引用技能与经验：把选中的技能/经验正文随下一条消息带给助手（最多 8 条）"
                >
                  引用{selectedKnowledge.length ? `（${selectedKnowledge.length}）` : ''}
                </Button>
                {backendBusy ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="x"
                    onClick={cancelNow}
                    loading={cancelling}
                    title="停止助手执行 / 取消等待审批"
                  >
                    停止
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  iconRight="arrowUpRight"
                  onClick={handleSend}
                  disabled={!canSend}
                  loading={sending}
                  title={
                    !dshReady
                      ? 'DSH 未连接，无法发送'
                      : inlineQuestionActive
                        ? '请先回答上方问题，提交后助手会自动继续'
                        : runStatus === 'input-required'
                          ? '等待 DSH 审批 / 回答中，请先处理或停止任务'
                          : backendBusy
                          ? '助手执行中，请稍候或先停止'
                          : input.trim()
                            ? '发送消息（Enter）'
                            : '请输入内容'
                  }
                >
                  发送
                </Button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      <Modal
        open={historyOpen}
        onClose={() => {
          if (!historyBusy) setHistoryOpen(false)
        }}
        title="会话历史"
        subtitle={`共 ${conversations.length} 个会话；切换或删除不会丢失其他会话`}
        icon="history"
        size="md"
        dismissible={!historyBusy}
        footer={
          <>
            <Button
              variant="primary"
              icon="plus"
              onClick={() => {
                setHistoryOpen(false)
                void doReset()
              }}
              disabled={resetting || historyBusy}
              loading={resetting}
            >
              新建会话
            </Button>
            <Button variant="ghost" onClick={() => setHistoryOpen(false)} disabled={historyBusy}>
              关闭
            </Button>
          </>
        }
      >
        <AssistantConversationList
          items={conversations}
          activeId={conversationId}
          loading={historyLoading}
          error={historyError}
          busy={historyBusy}
          onSelect={(id) => void handleSelectConversation(id)}
          onDelete={(id) => void handleDeleteConversation(id)}
          onRetry={() => void loadConversations()}
        />
      </Modal>

      <Modal
        open={resetOpen}
        onClose={requestCloseReset}
        title="新建会话？"
        subtitle="当前会话会保留在会话历史中"
        icon="sparkles"
        size="sm"
        dismissible={!resetting}
        footer={
          <>
            <Button variant="ghost" onClick={requestCloseReset} disabled={resetting}>
              取消
            </Button>
            <Button variant="primary" icon="plus" onClick={() => void doReset()} loading={resetting}>
              新建会话
            </Button>
          </>
        }
      >
        <div className="assistant-confirm">
          <p>
            当前会话共 {messages.length} 条消息
            {runStatus === 'input-required'
              ? '，正在等待你回答问题或审批；新建会话不会取消该等待'
              : isRunning || hasRunningAssistant
                ? '，助手正在执行中；新建会话不会停止当前任务'
                : ''}
            。
          </p>
          <p className="muted">
            新建会话不会删除当前会话；它和之前的会话都会保留在「会话历史」中，可随时切换或删除。工坊项目、产物与任务不受影响。
          </p>
        </div>
      </Modal>

      <KnowledgePicker
        open={knowledgePickerOpen}
        onClose={() => setKnowledgePickerOpen(false)}
        selected={selectedKnowledge}
        onConfirm={(entries) => {
          setSelectedKnowledge(entries.slice(0, KNOWLEDGE_REF_MAX))
          setKnowledgePickerOpen(false)
          if (entries.length) {
            toast('已引用技能/经验', { tone: 'info', detail: `${entries.length} 条 · 发送消息时随上下文带给助手` })
          }
        }}
      />
    </>
  )
}
