import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ApiError, errorText, isApiError, mediaPath, mediaUrl } from '../api/client'
import {
  clampZoom,
  getCanvas,
  putCanvas,
  type CanvasDoc,
  type CanvasEdge,
  type CanvasNode,
  type CanvasViewport,
} from '../api/canvas'
import {
  generateAssets,
  generateKeyframes,
  generateVideo,
  listAssets,
  listClips,
  listKeyframes,
  listSegments,
  parseScreenplay,
} from '../api/endpoints'
import { listWorkflows } from '../api/workflows'
import { batchSummary, cancelJobsBatch, retryJobsBatch } from '../api/batch'
import type { Asset, Clip, Job, Keyframe, ScreenplayParseApply, SegmentView } from '../api/types'
import type { WorkflowSummary } from '../api/workflowTypes'
import { useApp } from '../state/AppContext'
import { buildHash, navigate, useRoute } from '../lib/router'
import { cls } from '../lib/format'
import { isActiveJob, isFailedJob, useProjectJobs } from '../lib/jobs'
import { BatchBar, type BatchAction } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  IconButton,
  InlineNote,
  Modal,
  Select,
  Spinner,
  Textarea,
  TextInput,
} from '../components/ui/ui'
import { Icon, type IconName } from '../components/ui/Icon'
import { CanvasNodeView, type CanvasNodeAction } from '../components/canvas/CanvasNodeView'
import { CanvasMinimap } from '../components/canvas/CanvasMinimap'
import { NODE_TYPE_OPTIONS, nodeTypeLabel, nodeTypeMeta } from '../components/canvas/nodeMeta'
import '../styles/canvas.css'

/* ========================================================================== */
/* 类型 / 常量                                                                 */
/* ========================================================================== */

type SaveState = 'clean' | 'dirty' | 'saving' | 'error' | 'conflict'
type LoadState = 'loading' | 'ready' | 'error'
type LibTab = 'assets' | 'segments' | 'keyframes' | 'clips' | 'workflows' | 'basic'

type BulkRequest =
  | { kind: 'keyframes' | 'video'; groups: { ep: number; segs: number[] }[]; count: number }
  | { kind: 'assets'; targets: { asset_id: string; role?: string }[]; count: number }

interface LibraryData {
  assets: Asset[]
  segments: SegmentView[]
  keyframes: Keyframe[]
  clips: Clip[]
  workflows: WorkflowSummary[]
}

const EMPTY_LIBRARY: LibraryData = { assets: [], segments: [], keyframes: [], clips: [], workflows: [] }

interface Snapshot {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

type Interaction =
  | { kind: 'pan'; startX: number; startY: number; viewX: number; viewY: number }
  | { kind: 'drag'; startX: number; startY: number; origins: Record<string, { x: number; y: number }>; snapshot: Snapshot }
  | { kind: 'marquee'; startX: number; startY: number; additive: boolean }
  | { kind: 'link'; fromId: string; fromPort: 'in' | 'out' }

interface LibEntry {
  key: string
  type: string
  ref_id: string | null
  title: string
  subtitle: string
  thumb?: string
  video?: string
  icon: IconName
  data: Record<string, unknown>
  w: number
  h: number
}

const ASSET_KIND_LABELS: Record<string, string> = {
  char: '角色',
  env: '场景',
  prop: '道具',
  refmod: '参考模组',
}

const COLOR_PRESETS: { value: string; label: string }[] = [
  { value: '', label: '默认' },
  { value: '#eaa23a', label: '琥珀' },
  { value: '#58ca97', label: '绿色' },
  { value: '#79abff', label: '蓝色' },
  { value: '#b89dff', label: '紫色' },
  { value: '#f3707a', label: '红色' },
  { value: '#e9b652', label: '黄色' },
]

const AUTOSAVE_MS = 800
const HISTORY_LIMIT = 60

/* ========================================================================== */
/* 纯工具                                                                      */
/* ========================================================================== */

let idSeq = 0

function newId(prefix: string): string {
  idSeq += 1
  return `${prefix}_${Date.now().toString(36)}${idSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.closest) return false
  return Boolean(el.closest('button, a, input, textarea, select, [role="button"], [contenteditable="true"]'))
}

function edgeGeometry(
  from: CanvasNode,
  to: CanvasNode,
  fromPort = 'out',
  toPort = 'in',
): { d: string; midX: number; midY: number } {
  const sx = from.x + (fromPort === 'in' ? 0 : from.w)
  const sy = from.y + from.h / 2
  const tx = to.x + (toPort === 'out' ? to.w : 0)
  const ty = to.y + to.h / 2
  const dx = Math.max(36, Math.abs(tx - sx) * 0.5)
  const c1x = sx + (fromPort === 'in' ? -dx : dx)
  const c2x = tx + (toPort === 'out' ? dx : -dx)
  return {
    d: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ty}, ${tx} ${ty}`,
    midX: (sx + 3 * c1x + 3 * c2x + tx) / 8,
    midY: (sy + 3 * sy + 3 * ty + ty) / 8,
  }
}

function labelWidth(label: string): number {
  let w = 0
  for (const ch of Array.from(label)) w += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 13 : 7.5
  return w + 16
}

function makeNodeFromEntry(entry: LibEntry, x: number, y: number): CanvasNode {
  return {
    id: newId('n'),
    type: entry.type,
    title: entry.title,
    ref_id: entry.ref_id,
    x,
    y,
    w: entry.w,
    h: entry.h,
    color: '',
    collapsed: false,
    data: entry.data,
  }
}

/* ------------------------------------------------------------ 素材 → 节点条目 */

function buildAssetEntries(items: Asset[], pid: string): LibEntry[] {
  const meta = nodeTypeMeta('asset')
  return items.map((a) => {
    const image = mediaPath(a.selected_version?.image_path, pid) ?? ''
    const subtitle = [ASSET_KIND_LABELS[a.kind] ?? a.kind, a.role].filter(Boolean).join(' · ')
    return {
      key: a.id,
      type: 'asset',
      ref_id: a.id,
      title: a.name,
      subtitle,
      thumb: image || undefined,
      icon: 'user',
      data: { image, subtitle, kind: a.kind, role: a.role ?? '' },
      w: meta.w,
      h: meta.h,
    }
  })
}

function buildSegmentEntries(items: SegmentView[]): LibEntry[] {
  const meta = nodeTypeMeta('segment')
  return items.map((seg) => {
    const image = mediaUrl(seg.first_frame_url) ?? ''
    const title = seg.title ? `${seg.code} · ${seg.title}` : seg.code
    const subtitle = [`第 ${seg.ep} 集`, `段 ${seg.idx}`, seg.duration_sec != null ? `${seg.duration_sec}s` : '']
      .filter(Boolean)
      .join(' · ')
    return {
      key: seg.id,
      type: 'segment',
      ref_id: seg.id,
      title,
      subtitle,
      thumb: image || undefined,
      icon: 'book',
      data: {
        image,
        subtitle,
        ep: seg.ep,
        seg: seg.idx,
        code: seg.code,
        status: seg.status ?? '',
      },
      w: meta.w,
      h: meta.h,
    }
  })
}

function buildKeyframeEntries(items: Keyframe[], pid: string): LibEntry[] {
  const meta = nodeTypeMeta('keyframe')
  return items.map((kf) => {
    const image = mediaPath(kf.image_path, pid) ?? ''
    const code = kf.links?.[0]?.code
    const title = code ? `关键帧 ${code}` : `关键帧 ${kf.id.slice(-6)}`
    const subtitle = [kf.role, kf.version != null ? `v${kf.version}` : ''].filter(Boolean).join(' · ')
    return {
      key: kf.id,
      type: 'keyframe',
      ref_id: kf.id,
      title,
      subtitle,
      thumb: image || undefined,
      icon: 'image',
      data: {
        image,
        subtitle,
        segment_id: kf.segment_id ?? '',
        role: kf.role ?? '',
        version: kf.version ?? 1,
      },
      w: meta.w,
      h: meta.h,
    }
  })
}

function buildClipEntries(items: Clip[], pid: string): LibEntry[] {
  const meta = nodeTypeMeta('clip')
  return items.map((c) => {
    const video = mediaPath(c.video_path, pid) ?? ''
    const title = `片段 ${c.seg_code ?? ''}${c.version != null ? ` v${c.version}` : ''}`.trim()
    const subtitle = [
      c.duration_sec != null ? `${c.duration_sec}s` : '',
      c.width && c.height ? `${c.width}×${c.height}` : '',
      c.mode ?? '',
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      key: c.id,
      type: 'clip',
      ref_id: c.id,
      title,
      subtitle,
      video: video || undefined,
      icon: 'video',
      data: {
        video,
        subtitle,
        duration_sec: c.duration_sec ?? null,
        segment_id: c.segment_id ?? '',
        mode: c.mode ?? '',
      },
      w: meta.w,
      h: meta.h,
    }
  })
}

function buildWorkflowEntries(items: WorkflowSummary[]): LibEntry[] {
  const meta = nodeTypeMeta('workflow')
  return items.map((w) => {
    const subtitle = [w.kind, `${w.node_count ?? 0} 节点`].filter(Boolean).join(' · ')
    return {
      key: w.id,
      type: 'workflow',
      ref_id: w.id,
      title: w.name,
      subtitle,
      icon: 'layers',
      data: { subtitle, kind: w.kind, node_count: w.node_count ?? 0 },
      w: meta.w,
      h: meta.h,
    }
  })
}

/* ========================================================================== */
/* 小组件                                                                      */
/* ========================================================================== */

function LibraryRow({ entry, onAdd }: { entry: LibEntry; onAdd: (entry: LibEntry) => void }): JSX.Element {
  return (
    <div className="canvas-lib-row">
      <div className="canvas-lib-row__thumb">
        {entry.video ? (
          <video src={`${entry.video}#t=0.1`} muted playsInline preload="metadata" />
        ) : entry.thumb ? (
          <img src={entry.thumb} alt="" loading="lazy" />
        ) : (
          <Icon name={entry.icon} size={18} />
        )}
      </div>
      <div className="canvas-lib-row__main">
        <div className="canvas-lib-row__title" title={entry.title}>
          {entry.title}
        </div>
        {entry.subtitle ? (
          <div className="canvas-lib-row__sub" title={entry.subtitle}>
            {entry.subtitle}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="canvas-lib-row__add"
        title="添加到画布"
        aria-label={`添加 ${entry.title}`}
        onClick={() => onAdd(entry)}
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
  )
}

/* ========================================================================== */
/* 页面                                                                        */
/* ========================================================================== */

export function CanvasPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const { toast, projects, refreshQueue } = app
  const pid = route.segments[0] === 'p' ? route.segments[1] ?? '' : ''
  const project = useMemo(() => projects.find((p) => p.id === pid) ?? null, [projects, pid])
  // 关联任务：按选中的资产 / 分镜 / 关键帧 / 片段节点映射项目任务，用于批量取消 / 重试。
  const { jobs, error: jobsError, refresh: refreshJobs } = useProjectJobs(pid || null, { limit: 200 })

  /* ------------------------------------------------------------- 文档状态 */
  const [doc, setDoc] = useState<CanvasDoc | null>(null)
  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [loadError, setLoadError] = useState<ApiError | null>(null)
  const [view, setView] = useState<CanvasViewport>({ x: 0, y: 0, zoom: 1 })
  const [viewRev, setViewRev] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('clean')
  const [saveError, setSaveError] = useState('')

  const docRef = useRef<CanvasDoc | null>(null)
  const viewRef = useRef<CanvasViewport>({ x: 0, y: 0, zoom: 1 })
  const versionRef = useRef(0)
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const conflictRef = useRef(false)
  const epochRef = useRef(0)
  const genRef = useRef(0)
  const undoRef = useRef<Snapshot[]>([])
  const redoRef = useRef<Snapshot[]>([])
  const [historyTick, setHistoryTick] = useState(0)

  /* ------------------------------------------------------------- 选择状态 */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null)
  const selectedIdsRef = useRef<Set<string>>(new Set())
  const selectedEdgeRef = useRef<string | null>(null)

  /* ------------------------------------------------------------- 交互状态 */
  const [interaction, setInteraction] = useState<Interaction | null>(null)
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const [linkCursor, setLinkCursor] = useState<{ x: number; y: number } | null>(null)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const spaceHeldRef = useRef(false)
  const [cursorWorld, setCursorWorld] = useState<{ x: number; y: number } | null>(null)
  const cursorRef = useRef<{ x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 })
  const fieldSnapshotRef = useRef<Snapshot | null>(null)

  /* ------------------------------------------------------------- 素材库 */
  const [library, setLibrary] = useState<LibraryData>(EMPTY_LIBRARY)
  const [libLoading, setLibLoading] = useState(false)
  const [libLoaded, setLibLoaded] = useState(false)
  const [libErrors, setLibErrors] = useState<Record<string, string>>({})
  const [libTab, setLibTab] = useState<LibTab>('assets')
  const [libQuery, setLibQuery] = useState('')
  const [libOpen, setLibOpen] = useState(true)

  /* ------------------------------------------------------------- 执行动作 */
  const [parseTarget, setParseTarget] = useState<{ nodeId: string; text: string; existing: number } | null>(null)
  const [parseBusy, setParseBusy] = useState(false)
  const [parseError, setParseError] = useState('')
  const [bulkRequest, setBulkRequest] = useState<BulkRequest | null>(null)
  const [bulkBusy, setBulkBusy] = useState(false)
  const bulkBusyRef = useRef(false)
  const [jobsBusy, setJobsBusy] = useState<'cancel' | 'retry' | null>(null)

  const setNodeSelection = useCallback((ids: Iterable<string>) => {
    const next = new Set(ids)
    selectedIdsRef.current = next
    setSelectedIds(next)
  }, [])

  const setEdgeSelection = useCallback((id: string | null) => {
    selectedEdgeRef.current = id
    setSelectedEdgeId(id)
  }, [])

  const selectAllNodes = useCallback(() => {
    const cur = docRef.current
    if (!cur) return
    setEdgeSelection(null)
    setNodeSelection(cur.nodes.map((n) => n.id))
  }, [setEdgeSelection, setNodeSelection])

  const setDocState = useCallback((next: CanvasDoc) => {
    docRef.current = next
    epochRef.current += 1
    setDoc(next)
  }, [])

  const markDirty = useCallback(() => {
    dirtyRef.current = true
    setDirty(true)
    setSaveState((prev) => (prev === 'conflict' ? 'conflict' : prev === 'saving' ? 'saving' : 'dirty'))
  }, [])

  const pushHistory = useCallback((snapshot: Snapshot) => {
    undoRef.current.push({ nodes: snapshot.nodes, edges: snapshot.edges })
    if (undoRef.current.length > HISTORY_LIMIT) undoRef.current.shift()
    redoRef.current = []
    setHistoryTick((t) => t + 1)
  }, [])

  const mutateDoc = useCallback(
    (fn: (current: CanvasDoc) => CanvasDoc, opts: { history?: boolean } = {}) => {
      const cur = docRef.current
      if (!cur) return
      if (opts.history !== false) pushHistory({ nodes: cur.nodes, edges: cur.edges })
      setDocState(fn(cur))
      markDirty()
    },
    [pushHistory, setDocState, markDirty],
  )

  const applyView = useCallback(
    (next: Partial<CanvasViewport>) => {
      const cur = viewRef.current
      const merged: CanvasViewport = {
        x: next.x ?? cur.x,
        y: next.y ?? cur.y,
        zoom: clampZoom(next.zoom ?? cur.zoom),
      }
      viewRef.current = merged
      setView(merged)
      epochRef.current += 1
      setViewRev((v) => v + 1)
      if (docRef.current) markDirty()
    },
    [markDirty],
  )

  const clientToWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const rect = stageRef.current?.getBoundingClientRect()
    const v = viewRef.current
    const ox = rect ? rect.left : 0
    const oy = rect ? rect.top : 0
    return { x: (clientX - ox - v.x) / v.zoom, y: (clientY - oy - v.y) / v.zoom }
  }, [])

  const findNodeAt = useCallback((wx: number, wy: number, excludeId?: string): CanvasNode | null => {
    const cur = docRef.current
    if (!cur) return null
    for (let i = cur.nodes.length - 1; i >= 0; i -= 1) {
      const n = cur.nodes[i]
      if (n.id === excludeId || n.type === 'group') continue
      if (wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return n
    }
    return null
  }, [])

  /* ------------------------------------------------------------- 加载文档 */
  const loadDoc = useCallback(async () => {
    if (!pid) return
    const gen = genRef.current
    setLoadState('loading')
    setLoadError(null)
    try {
      const res = await getCanvas(pid)
      if (gen !== genRef.current) return
      const next = res.doc
      versionRef.current = res.version
      epochRef.current = 0
      docRef.current = next
      setDoc(next)
      const vp = { ...next.viewport }
      viewRef.current = vp
      setView(vp)
      setViewRev((v) => v + 1)
      undoRef.current = []
      redoRef.current = []
      setHistoryTick((t) => t + 1)
      fieldSnapshotRef.current = null
      dirtyRef.current = false
      setDirty(false)
      savingRef.current = false
      conflictRef.current = false
      setSaveState('clean')
      setSaveError('')
      setNodeSelection([])
      setEdgeSelection(null)
      setEditingNodeId(null)
      setInteraction(null)
      setMarquee(null)
      setLinkCursor(null)
      setLoadState('ready')
    } catch (e) {
      if (gen !== genRef.current) return
      setLoadState('error')
      setLoadError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    }
  }, [pid, setNodeSelection, setEdgeSelection])

  /* ------------------------------------------------------------- 加载素材 */
  const loadLibrary = useCallback(async (): Promise<LibraryData | null> => {
    if (!pid) return null
    const gen = genRef.current
    setLibLoading(true)
    setLibErrors({})
    const [a, s, k, c, w] = await Promise.allSettled([
      listAssets(pid),
      listSegments(pid),
      listKeyframes(pid),
      listClips(pid),
      listWorkflows(),
    ])
    if (gen !== genRef.current) return null
    const errors: Record<string, string> = {}
    if (a.status === 'rejected') errors.assets = errorText(a.reason)
    if (s.status === 'rejected') errors.segments = errorText(s.reason)
    if (k.status === 'rejected') errors.keyframes = errorText(k.reason)
    if (c.status === 'rejected') errors.clips = errorText(c.reason)
    if (w.status === 'rejected') errors.workflows = errorText(w.reason)
    const data: LibraryData = {
      assets: a.status === 'fulfilled' ? a.value : [],
      segments: s.status === 'fulfilled' ? s.value : [],
      keyframes: k.status === 'fulfilled' ? k.value : [],
      clips: c.status === 'fulfilled' ? c.value : [],
      workflows: w.status === 'fulfilled' ? w.value : [],
    }
    setLibrary(data)
    setLibErrors(errors)
    setLibLoading(false)
    setLibLoaded(true)
    return data
  }, [pid])

  /* ------------------------------------------------------------- 首次加载 */
  useEffect(() => {
    if (!pid) return
    genRef.current += 1
    docRef.current = null
    setDoc(null)
    setLoadState('loading')
    setLoadError(null)
    setLibrary(EMPTY_LIBRARY)
    setLibLoaded(false)
    setLibErrors({})
    setLibLoading(false)
    setParseTarget(null)
    setParseError('')
    setBulkRequest(null)
    setBulkBusy(false)
    bulkBusyRef.current = false
    setSaveState('clean')
    setSaveError('')
    setDirty(false)
    dirtyRef.current = false
    setNodeSelection([])
    setEdgeSelection(null)
    setEditingNodeId(null)
    setInteraction(null)
    setMarquee(null)
    setLinkCursor(null)
    cursorRef.current = null
    setCursorWorld(null)
    void loadDoc()
    void loadLibrary()
  }, [pid, loadDoc, loadLibrary, setNodeSelection, setEdgeSelection])

  /* ------------------------------------------------------------- 自动保存 */
  const saveNow = useCallback(async () => {
    const cur = docRef.current
    if (!cur || !dirtyRef.current || savingRef.current || conflictRef.current) return
    const gen = genRef.current
    const epoch = epochRef.current
    savingRef.current = true
    setSaveState('saving')
    const payload: CanvasDoc = { ...cur, viewport: { ...viewRef.current } }
    try {
      const res = await putCanvas(pid, payload, versionRef.current)
      if (gen !== genRef.current) return
      versionRef.current = res.version
      if (epochRef.current === epoch) {
        dirtyRef.current = false
        setDirty(false)
        setSaveState('clean')
        setSaveError('')
      } else {
        setSaveState('dirty')
      }
    } catch (e) {
      if (gen !== genRef.current) return
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      if (err.status === 409 || err.code === 'E_CONFLICT') {
        conflictRef.current = true
        setSaveState('conflict')
        setSaveError(err.message)
      } else {
        setSaveState('error')
        setSaveError(errorText(err))
      }
    } finally {
      savingRef.current = false
    }
  }, [pid])

  const retrySave = useCallback(() => {
    if (conflictRef.current) return
    setSaveState('dirty')
    void saveNow()
  }, [saveNow])

  useEffect(() => {
    if (!doc || !dirty || loadState !== 'ready') return
    if (saveState === 'saving' || saveState === 'error' || saveState === 'conflict') return
    const timer = window.setTimeout(() => {
      void saveNow()
    }, AUTOSAVE_MS)
    return () => window.clearTimeout(timer)
  }, [doc, dirty, viewRev, saveState, loadState, saveNow])

  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  /* ------------------------------------------------------------- 尺寸观察 */
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => setStageSize({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [loadState])

  /* ------------------------------------------------------------- 撤销/重做 */
  const undo = useCallback(() => {
    const cur = docRef.current
    if (!cur) return
    const prev = undoRef.current.pop()
    if (!prev) return
    redoRef.current.push({ nodes: cur.nodes, edges: cur.edges })
    setDocState({ ...cur, nodes: prev.nodes, edges: prev.edges })
    markDirty()
    setHistoryTick((t) => t + 1)
    const valid = new Set(prev.nodes.map((n) => n.id))
    setNodeSelection([...selectedIdsRef.current].filter((id) => valid.has(id)))
    if (selectedEdgeRef.current && !prev.edges.some((e) => e.id === selectedEdgeRef.current)) {
      setEdgeSelection(null)
    }
    setEditingNodeId(null)
  }, [setDocState, markDirty, setNodeSelection, setEdgeSelection])

  const redo = useCallback(() => {
    const cur = docRef.current
    if (!cur) return
    const next = redoRef.current.pop()
    if (!next) return
    undoRef.current.push({ nodes: cur.nodes, edges: cur.edges })
    setDocState({ ...cur, nodes: next.nodes, edges: next.edges })
    markDirty()
    setHistoryTick((t) => t + 1)
    const valid = new Set(next.nodes.map((n) => n.id))
    setNodeSelection([...selectedIdsRef.current].filter((id) => valid.has(id)))
    if (selectedEdgeRef.current && !next.edges.some((e) => e.id === selectedEdgeRef.current)) {
      setEdgeSelection(null)
    }
    setEditingNodeId(null)
  }, [setDocState, markDirty, setNodeSelection, setEdgeSelection])

  const canUndo = useMemo(() => undoRef.current.length > 0, [historyTick])
  const canRedo = useMemo(() => redoRef.current.length > 0, [historyTick])

  /* ------------------------------------------------------------- 字段编辑快照 */
  const beginFieldEdit = useCallback(() => {
    if (fieldSnapshotRef.current || !docRef.current) return
    fieldSnapshotRef.current = { nodes: docRef.current.nodes, edges: docRef.current.edges }
  }, [])

  const endFieldEdit = useCallback(() => {
    const snap = fieldSnapshotRef.current
    fieldSnapshotRef.current = null
    const cur = docRef.current
    if (!snap || !cur) return
    if (snap.nodes === cur.nodes && snap.edges === cur.edges) return
    undoRef.current.push(snap)
    if (undoRef.current.length > HISTORY_LIMIT) undoRef.current.shift()
    redoRef.current = []
    setHistoryTick((t) => t + 1)
  }, [])

  /* ------------------------------------------------------------- 节点/边更新 */
  const updateNodeById = useCallback(
    (id: string, patch: Partial<CanvasNode>, opts?: { history?: boolean }) => {
      mutateDoc(
        (d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }),
        opts,
      )
    },
    [mutateDoc],
  )

  const updateNodeDataById = useCallback(
    (id: string, dataPatch: Record<string, unknown>, opts?: { history?: boolean }) => {
      mutateDoc(
        (d) => ({
          ...d,
          nodes: d.nodes.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...dataPatch } } : n)),
        }),
        opts,
      )
    },
    [mutateDoc],
  )

  const updateEdgeById = useCallback(
    (id: string, patch: Partial<CanvasEdge>, opts?: { history?: boolean }) => {
      mutateDoc(
        (d) => ({ ...d, edges: d.edges.map((e) => (e.id === id ? { ...e, ...patch } : e)) }),
        opts,
      )
    },
    [mutateDoc],
  )

  const deleteNodeById = useCallback(
    (id: string) => {
      mutateDoc((d) => ({
        ...d,
        nodes: d.nodes.filter((n) => n.id !== id),
        edges: d.edges.filter((e) => e.from !== id && e.to !== id),
      }))
      if (selectedIdsRef.current.has(id)) {
        const next = new Set(selectedIdsRef.current)
        next.delete(id)
        setNodeSelection(next)
      }
      setEditingNodeId(null)
    },
    [mutateDoc, setNodeSelection],
  )

  const deleteSelection = useCallback(() => {
    const cur = docRef.current
    if (!cur) return
    const nodeIds = [...selectedIdsRef.current]
    const edgeId = selectedEdgeRef.current
    if (!nodeIds.length && !edgeId) return
    if (nodeIds.length) {
      const idSet = new Set(nodeIds)
      mutateDoc((d) => ({
        ...d,
        nodes: d.nodes.filter((n) => !idSet.has(n.id)),
        edges: d.edges.filter((e) => !idSet.has(e.from) && !idSet.has(e.to) && e.id !== edgeId),
      }))
      setNodeSelection([])
      setEdgeSelection(null)
    } else if (edgeId) {
      mutateDoc((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== edgeId) }))
      setEdgeSelection(null)
    }
    setEditingNodeId(null)
  }, [mutateDoc, setNodeSelection, setEdgeSelection])

  /** 克隆选中节点（偏移 40px），同时复制选中节点之间的内部连线。 */
  const cloneSelection = useCallback(() => {
    const cur = docRef.current
    if (!cur) return
    const ids = selectedIdsRef.current
    if (!ids.size) return
    const offset = 40
    const idMap = new Map<string, string>()
    const clones: CanvasNode[] = []
    for (const n of cur.nodes) {
      if (!ids.has(n.id)) continue
      const nid = newId('n')
      idMap.set(n.id, nid)
      clones.push({ ...n, id: nid, x: n.x + offset, y: n.y + offset, data: { ...n.data } })
    }
    if (!clones.length) return
    const clonedEdges: CanvasEdge[] = cur.edges
      .filter((e) => idMap.has(e.from) && idMap.has(e.to))
      .map((e) => ({ ...e, id: newId('e'), from: idMap.get(e.from) as string, to: idMap.get(e.to) as string }))
    mutateDoc((d) => ({ ...d, nodes: [...d.nodes, ...clones], edges: [...d.edges, ...clonedEdges] }))
    setNodeSelection(clones.map((c) => c.id))
    setEdgeSelection(null)
    setEditingNodeId(null)
    toast(`已克隆 ${clones.length} 个节点`, {
      tone: 'success',
      detail: clonedEdges.length
        ? `副本偏移 ${offset}px 并已选中，同时复制 ${clonedEdges.length} 条内部连线`
        : `副本偏移 ${offset}px 并已选中，可继续拖动`,
    })
  }, [mutateDoc, setNodeSelection, setEdgeSelection, toast])

  /* ------------------------------------------------------------- 节点创建 */
  const addNode = useCallback(
    (input: {
      type: string
      title?: string
      ref_id?: string | null
      data?: Record<string, unknown>
      w?: number
      h?: number
      x?: number
      y?: number
    }): string | null => {
      const cur = docRef.current
      if (!cur) return null
      const meta = nodeTypeMeta(input.type)
      const w = input.w ?? meta.w
      const h = input.h ?? meta.h
      let x: number
      let y: number
      if (input.x != null && input.y != null) {
        x = input.x
        y = input.y
      } else {
        const rect = stageRef.current?.getBoundingClientRect()
        const v = viewRef.current
        const cx = rect ? (rect.width / 2 - v.x) / v.zoom : 0
        const cy = rect ? (rect.height / 2 - v.y) / v.zoom : 0
        x = cx - w / 2
        y = cy - h / 2
        let guard = 0
        while (guard < 40 && cur.nodes.some((n) => Math.abs(n.x - x) < 24 && Math.abs(n.y - y) < 24)) {
          x += 28
          y += 28
          guard += 1
        }
      }
      const node: CanvasNode = {
        id: newId('n'),
        type: input.type,
        title: input.title?.trim() || meta.label,
        ref_id: input.ref_id ?? null,
        x: Math.round(x),
        y: Math.round(y),
        w,
        h,
        color: '',
        collapsed: false,
        data: input.data ? { ...input.data } : {},
      }
      mutateDoc((d) => ({ ...d, nodes: [...d.nodes, node] }))
      setNodeSelection([node.id])
      setEdgeSelection(null)
      return node.id
    },
    [mutateDoc, setNodeSelection, setEdgeSelection],
  )

  const addFromEntry = useCallback(
    (entry: LibEntry) => {
      addNode({
        type: entry.type,
        title: entry.title,
        ref_id: entry.ref_id,
        data: entry.data,
        w: entry.w,
        h: entry.h,
      })
    },
    [addNode],
  )

  /* ------------------------------------------------------------- 节点执行动作 */
  const resolveSegment = useCallback(
    (node: CanvasNode): { ep: number; seg: number } | null => {
      // ref_id 是最稳定的锚点；段表被替换/重排后优先按当前段表解析，data.ep/seg 仅作兜底。
      const found = node.ref_id ? library.segments.find((s) => s.id === node.ref_id) : undefined
      if (found) return { ep: found.ep, seg: found.idx }
      const ep = Number(node.data?.ep)
      const seg = Number(node.data?.seg)
      if (Number.isFinite(ep) && Number.isFinite(seg) && ep >= 1 && seg >= 1) {
        return { ep: Math.floor(ep), seg: Math.floor(seg) }
      }
      return null
    },
    [library.segments],
  )

  /* ------------------------------------------------------------- 关联任务 */
  const selectedNodes = useMemo(
    () => (doc ? doc.nodes.filter((n) => selectedIds.has(n.id)) : []),
    [doc, selectedIds],
  )

  const relatedJobs = useMemo(() => {
    const empty = { all: [] as Job[], active: [] as Job[], retryable: [] as Job[] }
    if (!selectedNodes.length || !jobs.length) return empty
    const segmentIds = new Set<string>()
    const assetIds = new Set<string>()
    for (const node of selectedNodes) {
      if (node.type === 'asset') {
        if (node.ref_id) assetIds.add(node.ref_id)
        continue
      }
      if (node.type === 'segment') {
        const target = resolveSegment(node)
        const seg = target
          ? library.segments.find((s) => s.ep === target.ep && s.idx === target.seg)
          : undefined
        if (seg) segmentIds.add(seg.id)
        continue
      }
      if (node.type === 'keyframe' && node.ref_id) {
        const kf = library.keyframes.find((k) => k.id === node.ref_id)
        if (kf?.segment_id) segmentIds.add(kf.segment_id)
        continue
      }
      if (node.type === 'clip' && node.ref_id) {
        const clip = library.clips.find((c) => c.id === node.ref_id)
        if (clip?.segment_id) segmentIds.add(clip.segment_id)
      }
    }
    if (!segmentIds.size && !assetIds.size) return empty
    const all = jobs.filter(
      (j) =>
        (j.target_type === 'asset' && assetIds.has(String(j.target_id))) ||
        (j.target_type === 'segment' && segmentIds.has(String(j.target_id))),
    )
    if (!all.length) return empty
    const active = all.filter(isActiveJob)
    // 每个目标+阶段只取最新一条失败任务，避免重复重试历史失败。
    const latestFailed = new Map<string, Job>()
    for (const j of all) {
      if (!isFailedJob(j)) continue
      const key = `${j.target_type}:${j.target_id}:${j.stage}`
      const prev = latestFailed.get(key)
      if (!prev || Date.parse(j.created_at ?? '') > Date.parse(prev.created_at ?? '')) latestFailed.set(key, j)
    }
    return { all, active, retryable: [...latestFailed.values()] }
  }, [selectedNodes, jobs, library.segments, library.keyframes, library.clips, resolveSegment])

  const generateForSegment = useCallback(
    async (node: CanvasNode, kind: 'keyframes' | 'video', opts: { force?: boolean } = {}) => {
      const target = resolveSegment(node)
      if (!target) {
        toast('缺少分集 / 段信息', {
          tone: 'warn',
          detail: '请重新从素材库添加分镜段节点，或确认节点 data.ep / data.seg',
        })
        return
      }
      try {
        const res =
          kind === 'keyframes'
            ? await generateKeyframes(pid, {
                ep: target.ep,
                segs: [{ ep: target.ep, seg: target.seg }],
                confirm: true,
                force: opts.force === true,
              })
            : await generateVideo(pid, {
                ep: target.ep,
                segs: [{ ep: target.ep, seg: target.seg }],
                confirm: true,
                force: opts.force === true,
              })
        const jobs = res.job_ids?.length ?? 0
        toast(kind === 'keyframes' ? '已入队关键帧生成' : '已入队视频生成', {
          tone: 'success',
          detail: `第 ${target.ep} 集 · 段 ${target.seg}${jobs ? ` · ${jobs} 个任务` : ''}${res.run_id ? ` · run ${res.run_id}` : ''}`,
        })
        void refreshQueue()
        void refreshJobs()
      } catch (e) {
        toast(kind === 'keyframes' ? '关键帧生成入队失败' : '视频生成入队失败', {
          tone: 'danger',
          detail: errorText(e),
        })
      }
    },
    [pid, resolveSegment, toast, refreshQueue, refreshJobs],
  )

  const applyParseScript = useCallback(
    async (text: string, nodeId: string | null) => {
      setParseBusy(true)
      setParseError('')
      try {
        const res = (await parseScreenplay(pid, { text, apply: true, ep: 1 })) as ScreenplayParseApply
        const added = Number(res.added ?? 0)
        toast('已解析为分镜', {
          tone: 'success',
          detail: `新增 ${added} 段${res.prompts_compiled ? ` · 自动编译提示词 ${res.prompts_compiled} 段` : ''}；段表已刷新`,
        })
        setParseTarget(null)
        void loadLibrary()
        if (nodeId) {
          updateNodeDataById(
            nodeId,
            { parsed_at: new Date().toISOString(), parsed_added: added },
            { history: false },
          )
        }
      } catch (e) {
        const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
        if (err.code === 'E_CONFIRM_REQUIRED') {
          setParseError('后端要求二次确认（E_CONFIRM_REQUIRED）。请到「剧本分镜」页手动替换 / 确认；本次未写入。')
        } else {
          setParseError(errorText(err))
        }
        toast('解析为分镜失败', { tone: 'danger', detail: errorText(err) })
      } finally {
        setParseBusy(false)
      }
    },
    [pid, toast, loadLibrary, updateNodeDataById],
  )

  const requestParseScript = useCallback(
    async (node: CanvasNode) => {
      const text = String(node.data?.text ?? '').trim()
      if (!text) {
        toast('脚本节点为空', { tone: 'warn', detail: '在属性面板「正文」粘贴脚本内容后再解析' })
        return
      }
      setParseBusy(true)
      setParseError('')
      try {
        const segs = await listSegments(pid)
        const existing = segs.filter((s) => s.ep === 1).length
        if (existing > 0) {
          setParseTarget({ nodeId: node.id, text, existing })
        } else {
          await applyParseScript(text, node.id)
        }
      } catch (e) {
        toast('读取段表失败', { tone: 'danger', detail: errorText(e) })
      } finally {
        setParseBusy(false)
      }
    },
    [pid, toast, applyParseScript],
  )

  const executeBulk = useCallback(
    async (req: BulkRequest) => {
      if (bulkBusyRef.current) return
      bulkBusyRef.current = true
      setBulkBusy(true)
      try {
        let jobs = 0
        if (req.kind === 'assets') {
          const res = await generateAssets(pid, { targets: req.targets, confirm: true })
          jobs += res.job_ids?.length ?? 0
        } else {
          for (const group of req.groups) {
            const segs = group.segs.map((seg) => ({ ep: group.ep, seg }))
            const res =
              req.kind === 'keyframes'
                ? await generateKeyframes(pid, { ep: group.ep, segs, confirm: true })
                : await generateVideo(pid, { ep: group.ep, segs, confirm: true })
            jobs += res.job_ids?.length ?? 0
          }
        }
        toast(
          req.kind === 'keyframes'
            ? '已入队批量关键帧生成'
            : req.kind === 'video'
              ? '已入队批量视频生成'
              : '已入队批量资产生成',
          { tone: 'success', detail: `共 ${req.count} 个目标${jobs ? ` · ${jobs} 个任务` : ''}` },
        )
        setBulkRequest(null)
        void refreshQueue()
        void refreshJobs()
      } catch (e) {
        toast('批量生成入队失败', { tone: 'danger', detail: errorText(e) })
      } finally {
        bulkBusyRef.current = false
        setBulkBusy(false)
      }
    },
    [pid, toast, refreshQueue, refreshJobs],
  )

  const requestBulkGenerate = useCallback(
    (kind: 'keyframes' | 'video' | 'assets') => {
      const cur = docRef.current
      if (!cur) return
      const selected = cur.nodes.filter((n) => selectedIdsRef.current.has(n.id))
      if (kind === 'assets') {
        const targets = selected
          .filter((n) => n.type === 'asset' && n.ref_id)
          .map((n) => ({
            asset_id: String(n.ref_id),
            role: typeof n.data?.role === 'string' && n.data.role ? n.data.role : undefined,
          }))
        if (!targets.length) {
          toast('没有可生成的资产节点', { tone: 'info' })
          return
        }
        const req: BulkRequest = { kind: 'assets', targets, count: targets.length }
        if (targets.length > 3) setBulkRequest(req)
        else void executeBulk(req)
        return
      }
      const byEp = new Map<number, Set<number>>()
      for (const node of selected) {
        if (node.type !== 'segment') continue
        const target = resolveSegment(node)
        if (!target) continue
        const set = byEp.get(target.ep) ?? new Set<number>()
        set.add(target.seg)
        byEp.set(target.ep, set)
      }
      const groups = [...byEp.entries()]
        .map(([ep, set]) => ({ ep, segs: [...set].sort((a, b) => a - b) }))
        .sort((a, b) => a.ep - b.ep)
      const count = groups.reduce((sum, g) => sum + g.segs.length, 0)
      if (!count) {
        toast('没有可生成的分镜段节点', { tone: 'info', detail: '请选择带 ep / seg 信息的分镜段节点' })
        return
      }
      const req: BulkRequest = { kind, groups, count }
      if (count > 3) setBulkRequest(req)
      else void executeBulk(req)
    },
    [resolveSegment, toast, executeBulk],
  )

  /* ------------------------------------------------------------- 批量任务 / 动作 */
  const cancelSelectedJobs = useCallback(async () => {
    const ids = relatedJobs.active.map((j) => j.id)
    if (!ids.length || jobsBusy) return
    if (
      !window.confirm(
        `取消选中的 ${ids.length} 个关联任务？\n排队中的会立即取消；运行中的会请求停止（ComfyUI 侧可能需数秒收尾）。`,
      )
    ) {
      return
    }
    setJobsBusy('cancel')
    try {
      const res = await cancelJobsBatch(ids, { projectId: pid, confirm: true })
      const skipped = res.skipped?.length ?? 0
      const detail = [
        res.requested ? `${res.requested} 个运行中任务已请求停止` : '',
        skipped ? `${skipped} 个已结束任务跳过` : '',
        res.errors.length ? `${res.errors.length} 个失败：${res.errors[0].error}` : '',
      ]
        .filter(Boolean)
        .join('；')
      toast(`已取消 ${res.cancelled} 个任务`, {
        tone: res.errors.length ? 'warn' : 'success',
        detail: detail || undefined,
      })
      void refreshJobs()
      void refreshQueue()
    } catch (e) {
      toast('批量取消任务失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setJobsBusy(null)
    }
  }, [relatedJobs.active, jobsBusy, pid, toast, refreshJobs, refreshQueue])

  const retrySelectedJobs = useCallback(async () => {
    const ids = relatedJobs.retryable.map((j) => j.id)
    if (!ids.length || jobsBusy) return
    if (!window.confirm(`重试选中的 ${ids.length} 个失败/取消/中断任务？\n每个任务会新建一个排队任务，旧任务保留。`)) return
    setJobsBusy('retry')
    try {
      const res = await retryJobsBatch(ids, { confirm: true })
      const summary = batchSummary('重试任务', {
        ok: res.retried,
        failed: res.errors.length,
        errors: res.errors.map((e) => ({ key: e.job_id, error: e.error })),
      })
      const skipped = res.skipped?.length ?? 0
      toast(summary.text, {
        tone: summary.tone,
        detail: [summary.detail, skipped ? `${skipped} 个不可重试任务跳过` : ''].filter(Boolean).join('；') || undefined,
      })
      void refreshJobs()
      void refreshQueue()
    } catch (e) {
      toast('批量重试任务失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setJobsBusy(null)
    }
  }, [relatedJobs.retryable, jobsBusy, toast, refreshJobs, refreshQueue])

  const canvasBatchActions = useMemo<BatchAction[]>(() => {
    const actions: BatchAction[] = []
    const segTargets = new Set<string>()
    for (const node of selectedNodes) {
      if (node.type !== 'segment') continue
      const target = resolveSegment(node)
      if (target) segTargets.add(`${target.ep}:${target.seg}`)
    }
    const segCount = segTargets.size
    const assetIds = new Set(
      selectedNodes.filter((n) => n.type === 'asset' && n.ref_id).map((n) => String(n.ref_id)),
    )
    const assetCount = assetIds.size
    if (segCount > 0) {
      actions.push({
        key: 'gen-keyframes',
        label: `生成关键帧（${segCount}）`,
        icon: 'image',
        onClick: () => requestBulkGenerate('keyframes'),
        disabled: bulkBusy,
        title: '为选中的分镜段节点批量入队关键帧生成（>3 段会先确认）',
      })
      actions.push({
        key: 'gen-video',
        label: `生成视频（${segCount}）`,
        icon: 'video',
        onClick: () => requestBulkGenerate('video'),
        disabled: bulkBusy,
        title: '为选中的分镜段节点批量入队视频生成（>3 段会先确认）',
      })
    }
    if (assetCount > 0) {
      actions.push({
        key: 'gen-assets',
        label: `生成资产（${assetCount}）`,
        icon: 'user',
        onClick: () => requestBulkGenerate('assets'),
        disabled: bulkBusy,
        title: '为选中的资产节点批量入队资产生成（>3 个会先确认）',
      })
    }
    actions.push({
      key: 'clone',
      label: '克隆',
      icon: 'copy',
      onClick: cloneSelection,
      title: '克隆选中节点（偏移 40px，并复制内部连线）',
    })
    if (relatedJobs.active.length > 0) {
      actions.push({
        key: 'cancel-jobs',
        label: `取消任务（${relatedJobs.active.length}）`,
        icon: 'xCircle',
        onClick: () => void cancelSelectedJobs(),
        loading: jobsBusy === 'cancel',
        disabled: jobsBusy !== null,
        title: '取消选中节点关联的排队/运行中任务',
      })
    }
    if (relatedJobs.retryable.length > 0) {
      actions.push({
        key: 'retry-jobs',
        label: `重试任务（${relatedJobs.retryable.length}）`,
        icon: 'rotate',
        onClick: () => void retrySelectedJobs(),
        loading: jobsBusy === 'retry',
        disabled: jobsBusy !== null,
        title: '重试选中节点关联的失败/取消/中断任务',
      })
    }
    actions.push({
      key: 'delete',
      label: '删除',
      icon: 'trash',
      variant: 'danger',
      onClick: deleteSelection,
      title: '删除选中节点及关联连线（可 Ctrl+Z 撤销）',
    })
    return actions
  }, [
    selectedNodes,
    resolveSegment,
    requestBulkGenerate,
    bulkBusy,
    cloneSelection,
    relatedJobs,
    jobsBusy,
    cancelSelectedJobs,
    retrySelectedJobs,
    deleteSelection,
  ])

  const allNodesSelected = useMemo(
    () => Boolean(doc && doc.nodes.length > 0 && doc.nodes.every((n) => selectedIds.has(n.id))),
    [doc, selectedIds],
  )
  const someNodesSelected = selectedIds.size > 0

  const buildNodeActions = useCallback(
    (node: CanvasNode): CanvasNodeAction[] => {
      const actions: CanvasNodeAction[] = []
      const go = (path: string) => () => navigate(path)
      switch (node.type) {
        case 'segment':
          actions.push({ key: 'open-screenplay', label: '打开分镜页', icon: 'book', onSelect: go(`/p/${pid}/screenplay`) })
          actions.push({
            key: 'gen-keyframes',
            label: '生成关键帧',
            icon: 'image',
            onSelect: () => void generateForSegment(node, 'keyframes'),
          })
          actions.push({
            key: 'gen-video',
            label: '生成视频',
            icon: 'video',
            onSelect: () => void generateForSegment(node, 'video'),
          })
          actions.push({
            key: 'reroll-video',
            label: '重拍视频（新版本）',
            icon: 'refresh',
            onSelect: () => void generateForSegment(node, 'video', { force: true }),
          })
          {
            const target = resolveSegment(node)
            if (target) {
              actions.push({
                key: 'open-combo',
                label: '换模型 / 配方',
                icon: 'sliders',
                onSelect: () => navigate(`/p/${pid}/combo?scope=seg&seg=${target.seg}&ep=${target.ep}`),
              })
            }
          }
          break
        case 'asset':
          actions.push({ key: 'open-assets', label: '打开资产页', icon: 'image', onSelect: go(`/p/${pid}/assets`) })
          break
        case 'keyframe':
        case 'clip':
          actions.push({ key: 'open-video', label: '打开视频页', icon: 'video', onSelect: go(`/p/${pid}/video`) })
          break
        case 'edit':
          actions.push({ key: 'open-edit', label: '打开剪辑台', icon: 'clapper', onSelect: go(`/p/${pid}/edit`) })
          break
        case 'subtitle':
          actions.push({ key: 'open-subtitles', label: '打开字幕台', icon: 'fileText', onSelect: go(`/p/${pid}/subtitles`) })
          break
        case 'card':
          actions.push({
            key: 'open-cards',
            label: '打开卡片台',
            icon: 'fileText',
            onSelect: () => navigate(buildHash(`/p/${pid}/subtitles`, { tab: 'cards' })),
          })
          break
        case 'workflow':
          actions.push({
            key: 'open-workflow',
            label: '打开工作流页',
            icon: 'layers',
            onSelect: () => navigate(node.ref_id ? buildHash('/workflows', { wid: node.ref_id }) : '/workflows'),
          })
          break
        case 'script':
          actions.push({
            key: 'parse-script',
            label: '解析为分镜',
            icon: 'book',
            onSelect: () => void requestParseScript(node),
          })
          break
        case 'text':
        case 'note':
          if (node.data?.kind === 'script') {
            actions.push({
              key: 'parse-script',
              label: '解析为分镜',
              icon: 'book',
              onSelect: () => void requestParseScript(node),
            })
          }
          break
        default:
          break
      }
      return actions
    },
    [pid, generateForSegment, requestParseScript, resolveSegment],
  )

  const onNodeDoubleClick = useCallback(
    (node: CanvasNode) => {
      const isScript = node.type === 'script' || node.data?.kind === 'script' || (node.type === 'text' && node.title === '脚本')
      if (isScript) void requestParseScript(node)
    },
    [requestParseScript],
  )

  const askAi = useCallback(() => {
    const cur = docRef.current
    const selected = cur ? cur.nodes.filter((n) => selectedIdsRef.current.has(n.id)) : []
    const picked = selected.length ? selected : cur?.nodes ?? []
    const detail = {
      pid,
      project_id: pid,
      project_title: project?.title ?? '',
      nodeIds: picked.map((n) => n.id),
      selectedNodeIds: selected.map((n) => n.id),
      nodes: picked.map((n) => ({ id: n.id, type: n.type, title: n.title, ref_id: n.ref_id, data: n.data })),
      edge_count: cur?.edges.length ?? 0,
      ts: Date.now(),
    }
    try {
      window.localStorage.setItem('manju.canvas.context', JSON.stringify(detail))
    } catch {
      /* localStorage 不可用时仍派发事件 */
    }
    window.dispatchEvent(new CustomEvent('manju:canvas-context', { detail }))
    toast(selected.length ? `已把 ${selected.length} 个选中节点交给 AI 助手` : '已把画布信息交给 AI 助手', {
      tone: 'info',
      detail: '已写入 localStorage[manju.canvas.context] 并派发 manju:canvas-context 事件',
    })
  }, [pid, project, toast])

  /* ------------------------------------------------------------- 视图操作 */
  const fitNodes = useCallback(
    (nodes: CanvasNode[]) => {
      const el = stageRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (!nodes.length) {
        applyView({ x: 0, y: 0, zoom: 1 })
        return
      }
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const n of nodes) {
        minX = Math.min(minX, n.x)
        minY = Math.min(minY, n.y)
        maxX = Math.max(maxX, n.x + n.w)
        maxY = Math.max(maxY, n.y + n.h)
      }
      const padding = 80
      const bw = Math.max(1, maxX - minX + padding * 2)
      const bh = Math.max(1, maxY - minY + padding * 2)
      const zoom = clampZoom(Math.min((rect.width - 40) / bw, (rect.height - 40) / bh))
      const cx = (minX + maxX) / 2
      const cy = (minY + maxY) / 2
      applyView({ x: rect.width / 2 - cx * zoom, y: rect.height / 2 - cy * zoom, zoom })
    },
    [applyView],
  )

  const setZoomAtCenter = useCallback(
    (targetZoom: number) => {
      const el = stageRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const cur = viewRef.current
      const zoom = clampZoom(targetZoom)
      if (zoom === cur.zoom) return
      const mx = rect.width / 2
      const my = rect.height / 2
      const wx = (mx - cur.x) / cur.zoom
      const wy = (my - cur.y) / cur.zoom
      applyView({ x: mx - wx * zoom, y: my - wy * zoom, zoom })
    },
    [applyView],
  )

  /* ------------------------------------------------------------- 载入项目素材 */
  const handleLoadMaterials = useCallback(async () => {
    let data: LibraryData | null = libLoaded ? library : null
    if (!data) data = await loadLibrary()
    if (!data) return
    const cur = docRef.current
    if (!cur) return
    const existing = new Set(
      cur.nodes
        .filter((n) => n.ref_id)
        .map((n) => `${n.type}:${n.ref_id}`),
    )
    const groups: { entries: LibEntry[] }[] = [
      { entries: buildAssetEntries(data.assets, pid) },
      { entries: buildSegmentEntries(data.segments) },
      { entries: buildKeyframeEntries(data.keyframes, pid) },
      { entries: buildClipEntries(data.clips, pid) },
      { entries: buildWorkflowEntries(data.workflows) },
    ]
    const newNodes: CanvasNode[] = []
    let x = 0
    for (const group of groups) {
      let y = 0
      let colWidth = 0
      for (const entry of group.entries) {
        const key = `${entry.type}:${entry.ref_id ?? entry.key}`
        if (existing.has(key)) continue
        newNodes.push(makeNodeFromEntry(entry, x, y))
        y += entry.h + 28
        colWidth = Math.max(colWidth, entry.w)
      }
      if (colWidth > 0) x += colWidth + 48
    }
    if (!newNodes.length) {
      const hasAny = groups.some((g) => g.entries.length > 0)
      const firstError = Object.values(libErrors)[0]
      if (!hasAny && firstError) {
        toast('素材加载失败', { tone: 'danger', detail: firstError })
      } else {
        toast(hasAny ? '素材已全部在画布上' : '项目暂无可载入的素材', { tone: 'info' })
      }
      return
    }
    mutateDoc((d) => ({ ...d, nodes: [...d.nodes, ...newNodes] }))
    fitNodes([...cur.nodes, ...newNodes])
    setNodeSelection([])
    toast(`已载入 ${newNodes.length} 个素材节点`, { tone: 'success' })
  }, [libLoaded, library, libErrors, loadLibrary, pid, mutateDoc, fitNodes, toast, setNodeSelection])

  /* ------------------------------------------------------------- 指针交互 */
  const onStagePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceHeldRef.current)) {
        e.preventDefault()
        setInteraction({
          kind: 'pan',
          startX: e.clientX,
          startY: e.clientY,
          viewX: viewRef.current.x,
          viewY: viewRef.current.y,
        })
        return
      }
      if (e.button !== 0) return
      if (!docRef.current) return
      if (!e.shiftKey) {
        setNodeSelection([])
        setEdgeSelection(null)
      }
      const p = clientToWorld(e.clientX, e.clientY)
      setInteraction({ kind: 'marquee', startX: p.x, startY: p.y, additive: e.shiftKey })
      setMarquee({ x: p.x, y: p.y, w: 0, h: 0 })
    },
    [clientToWorld, setNodeSelection, setEdgeSelection],
  )

  const onNodePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, node: CanvasNode) => {
      if (e.button !== 0 || spaceHeldRef.current) return
      e.stopPropagation()
      if (!docRef.current) return
      setEdgeSelection(null)
      let next: Set<string>
      if (e.shiftKey) {
        next = new Set(selectedIdsRef.current)
        if (next.has(node.id)) {
          next.delete(node.id)
          setNodeSelection(next)
          return
        }
        next.add(node.id)
      } else if (selectedIdsRef.current.has(node.id)) {
        next = new Set(selectedIdsRef.current)
      } else {
        next = new Set([node.id])
      }
      setNodeSelection(next)
      const origins: Record<string, { x: number; y: number }> = {}
      for (const id of next) {
        const n = docRef.current.nodes.find((x) => x.id === id)
        if (n) origins[id] = { x: n.x, y: n.y }
      }
      setInteraction({
        kind: 'drag',
        startX: e.clientX,
        startY: e.clientY,
        origins,
        snapshot: { nodes: docRef.current.nodes, edges: docRef.current.edges },
      })
    },
    [setEdgeSelection, setNodeSelection],
  )

  const onPortPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, node: CanvasNode, port: 'in' | 'out') => {
      if (e.button !== 0 || spaceHeldRef.current) return
      e.stopPropagation()
      e.preventDefault()
      setEdgeSelection(null)
      setLinkCursor(clientToWorld(e.clientX, e.clientY))
      setInteraction({ kind: 'link', fromId: node.id, fromPort: port })
    },
    [clientToWorld, setEdgeSelection],
  )

  const onDoubleClickTitle = useCallback(
    (node: CanvasNode) => {
      beginFieldEdit()
      setEditingNodeId(node.id)
    },
    [beginFieldEdit],
  )

  const onTitleCommit = useCallback(
    (node: CanvasNode, title: string) => {
      const next = title.trim() || nodeTypeLabel(node.type)
      const cur = docRef.current
      const existing = cur?.nodes.find((n) => n.id === node.id)
      if (existing && existing.title !== next) {
        updateNodeById(node.id, { title: next }, { history: false })
      }
      endFieldEdit()
      setEditingNodeId(null)
    },
    [updateNodeById, endFieldEdit],
  )

  const onTitleCancel = useCallback(() => {
    endFieldEdit()
    setEditingNodeId(null)
  }, [endFieldEdit])

  const onToggleCollapse = useCallback(
    (node: CanvasNode) => {
      updateNodeById(node.id, { collapsed: !node.collapsed }, { history: true })
    },
    [updateNodeById],
  )

  /* ------------------------------------------------------------- 指针手势 effect */
  useEffect(() => {
    if (!interaction) return
    let moved = false
    const onMove = (e: PointerEvent) => {
      if (interaction.kind === 'pan') {
        applyView({
          x: interaction.viewX + (e.clientX - interaction.startX),
          y: interaction.viewY + (e.clientY - interaction.startY),
        })
        return
      }
      if (interaction.kind === 'drag') {
        const zoom = viewRef.current.zoom
        const dx = (e.clientX - interaction.startX) / zoom
        const dy = (e.clientY - interaction.startY) / zoom
        if (!moved) {
          if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) return
          moved = true
          pushHistory(interaction.snapshot)
        }
        const cur = docRef.current
        if (!cur) return
        const nextNodes = cur.nodes.map((n) => {
          const origin = interaction.origins[n.id]
          if (!origin) return n
          return {
            ...n,
            x: Math.round((origin.x + dx) * 100) / 100,
            y: Math.round((origin.y + dy) * 100) / 100,
          }
        })
        setDocState({ ...cur, nodes: nextNodes })
        markDirty()
        return
      }
      if (interaction.kind === 'marquee') {
        const p = clientToWorld(e.clientX, e.clientY)
        setMarquee({
          x: Math.min(interaction.startX, p.x),
          y: Math.min(interaction.startY, p.y),
          w: Math.abs(p.x - interaction.startX),
          h: Math.abs(p.y - interaction.startY),
        })
        return
      }
      if (interaction.kind === 'link') {
        setLinkCursor(clientToWorld(e.clientX, e.clientY))
      }
    }

    const onUp = (e: PointerEvent) => {
      if (interaction.kind === 'marquee') {
        const p = clientToWorld(e.clientX, e.clientY)
        const x1 = Math.min(interaction.startX, p.x)
        const y1 = Math.min(interaction.startY, p.y)
        const x2 = Math.max(interaction.startX, p.x)
        const y2 = Math.max(interaction.startY, p.y)
        const cur = docRef.current
        if (cur && (x2 - x1 > 3 || y2 - y1 > 3)) {
          const hits = cur.nodes
            .filter((n) => n.x < x2 && n.x + n.w > x1 && n.y < y2 && n.y + n.h > y1)
            .map((n) => n.id)
          if (interaction.additive) setNodeSelection([...selectedIdsRef.current, ...hits])
          else setNodeSelection(hits)
        }
        setMarquee(null)
      } else if (interaction.kind === 'link') {
        const p = clientToWorld(e.clientX, e.clientY)
        const target = findNodeAt(p.x, p.y, interaction.fromId)
        if (target) {
          const from = interaction.fromPort === 'out' ? interaction.fromId : target.id
          const to = interaction.fromPort === 'out' ? target.id : interaction.fromId
          const cur = docRef.current
          if (cur && !cur.edges.some((ed) => ed.from === from && ed.to === to)) {
            const edge: CanvasEdge = {
              id: newId('e'),
              from,
              to,
              from_port: 'out',
              to_port: 'in',
              label: '',
              style: { arrow: true },
            }
            mutateDoc((d) => ({ ...d, edges: [...d.edges, edge] }))
            setEdgeSelection(edge.id)
            setNodeSelection([])
          }
        }
        setLinkCursor(null)
      }
      setInteraction(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [
    interaction,
    applyView,
    pushHistory,
    setDocState,
    markDirty,
    clientToWorld,
    setNodeSelection,
    setEdgeSelection,
    mutateDoc,
    findNodeAt,
  ])

  /* ------------------------------------------------------------- 滚轮缩放 */
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const cur = viewRef.current
      const factor = Math.exp(-e.deltaY * 0.0015)
      const zoom = clampZoom(cur.zoom * factor)
      if (zoom === cur.zoom) return
      const wx = (mx - cur.x) / cur.zoom
      const wy = (my - cur.y) / cur.zoom
      applyView({ x: mx - wx * zoom, y: my - wy * zoom, zoom })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [applyView, loadState])

  /* ------------------------------------------------------------- 键盘 */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return
      if (e.code === 'Space') {
        if (isInteractiveTarget(e.target)) return
        e.preventDefault()
        spaceHeldRef.current = true
        setSpaceHeld(true)
        return
      }
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
        return
      }
      if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        selectAllNodes()
        return
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        deleteSelection()
        return
      }
      if (e.key === 'Escape') {
        setNodeSelection([])
        setEdgeSelection(null)
        setEditingNodeId(null)
        setInteraction(null)
        setMarquee(null)
        setLinkCursor(null)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spaceHeldRef.current = false
        setSpaceHeld(false)
      }
    }
    const onBlur = () => {
      spaceHeldRef.current = false
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [undo, redo, deleteSelection, setNodeSelection, setEdgeSelection, selectAllNodes])

  /* ------------------------------------------------------------- 派生数据 */
  const nodeMap = useMemo(() => {
    const map = new Map<string, CanvasNode>()
    if (doc) for (const n of doc.nodes) map.set(n.id, n)
    return map
  }, [doc])

  const orderedNodes = useMemo(() => {
    if (!doc) return []
    return [...doc.nodes].sort((a, b) => (a.type === 'group' ? 0 : 1) - (b.type === 'group' ? 0 : 1))
  }, [doc])

  const selectedNode = useMemo(() => {
    if (!doc || selectedIds.size !== 1) return null
    const [id] = [...selectedIds]
    return doc.nodes.find((n) => n.id === id) ?? null
  }, [doc, selectedIds])

  const selectedEdge = useMemo(() => {
    if (!doc || !selectedEdgeId) return null
    return doc.edges.find((e) => e.id === selectedEdgeId) ?? null
  }, [doc, selectedEdgeId])

  const entries = useMemo(
    () => ({
      assets: buildAssetEntries(library.assets, pid),
      segments: buildSegmentEntries(library.segments),
      keyframes: buildKeyframeEntries(library.keyframes, pid),
      clips: buildClipEntries(library.clips, pid),
      workflows: buildWorkflowEntries(library.workflows),
    }),
    [library, pid],
  )

  const currentEntries: LibEntry[] = libTab === 'basic' ? [] : entries[libTab]
  const filteredEntries = useMemo(() => {
    const q = libQuery.trim().toLowerCase()
    if (!q) return currentEntries
    return currentEntries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.subtitle.toLowerCase().includes(q) ||
        (e.ref_id ?? '').toLowerCase().includes(q),
    )
  }, [currentEntries, libQuery])

  const tabItems = useMemo(
    () => [
      { key: 'assets', label: '资产', count: library.assets.length },
      { key: 'segments', label: '分镜', count: library.segments.length },
      { key: 'keyframes', label: '关键帧', count: library.keyframes.length },
      { key: 'clips', label: '视频', count: library.clips.length },
      { key: 'workflows', label: '工作流', count: library.workflows.length },
      { key: 'basic', label: '基础' },
    ],
    [library],
  )

  const saveLabel =
    saveState === 'saving'
      ? '保存中…'
      : saveState === 'conflict'
        ? '版本冲突'
        : saveState === 'error'
          ? '保存失败'
          : dirty
            ? '未保存'
            : '已保存'
  const saveTone: 'info' | 'danger' | 'warn' | 'success' =
    saveState === 'saving'
      ? 'info'
      : saveState === 'conflict' || saveState === 'error'
        ? 'danger'
        : dirty
          ? 'warn'
          : 'success'

  const hasSelection = selectedIds.size > 0 || !!selectedEdgeId

  let tempLinkPath: string | null = null
  if (interaction?.kind === 'link' && linkCursor) {
    const fromNode = nodeMap.get(interaction.fromId)
    if (fromNode) {
      const sx = fromNode.x + (interaction.fromPort === 'out' ? fromNode.w : 0)
      const sy = fromNode.y + fromNode.h / 2
      const dx = Math.max(36, Math.abs(linkCursor.x - sx) * 0.5)
      const c1x = sx + (interaction.fromPort === 'out' ? dx : -dx)
      const c2x = linkCursor.x + (interaction.fromPort === 'out' ? -dx : dx)
      tempLinkPath = `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${linkCursor.y}, ${linkCursor.x} ${linkCursor.y}`
    }
  }

  /* ------------------------------------------------------------- 属性面板回调 */
  const patchSelectedNode = useCallback(
    (patch: Partial<CanvasNode>, opts?: { history?: boolean }) => {
      const id = [...selectedIdsRef.current][0]
      if (!id) return
      updateNodeById(id, patch, opts)
    },
    [updateNodeById],
  )

  const patchSelectedNodeData = useCallback(
    (dataPatch: Record<string, unknown>, opts?: { history?: boolean }) => {
      const id = [...selectedIdsRef.current][0]
      if (!id) return
      updateNodeDataById(id, dataPatch, opts)
    },
    [updateNodeDataById],
  )

  const applyColorToSelection = useCallback(
    (color: string) => {
      const ids = selectedIdsRef.current
      if (!ids.size) return
      mutateDoc((d) => ({
        ...d,
        nodes: d.nodes.map((n) => (ids.has(n.id) ? { ...n, color } : n)),
      }))
    },
    [mutateDoc],
  )

  /* ======================================================================== */
  /* 渲染                                                                     */
  /* ======================================================================== */

  if (!pid) {
    return (
      <div className="page">
        <EmptyState
          icon="grid"
          title="缺少项目 ID"
          description="请从项目列表打开一个项目，再进入无限画布。"
          action={
            <Button variant="primary" icon="folder" onClick={() => (window.location.hash = '#/')}>
              项目列表
            </Button>
          }
        />
      </div>
    )
  }

  const renderNodeInspector = (node: CanvasNode): JSX.Element => {
    const nodeActions = buildNodeActions(node)
    return (
    <div className="canvas-panel">
      <div className="canvas-panel__head">
        <span className="canvas-panel__title">
          <Icon name="sliders" size={14} /> 节点属性
        </span>
        <button type="button" className="canvas-panel__close" aria-label="取消选择" onClick={() => setNodeSelection([])}>
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="canvas-panel__body">
        <label className="canvas-field">
          <span>标题</span>
          <TextInput
            value={node.title}
            onFocus={beginFieldEdit}
            onChange={(e) => patchSelectedNode({ title: e.target.value }, { history: false })}
            onBlur={endFieldEdit}
          />
        </label>
        <label className="canvas-field">
          <span>类型</span>
          <Select
            options={NODE_TYPE_OPTIONS}
            value={node.type}
            onChange={(value) => patchSelectedNode({ type: value }, { history: true })}
          />
        </label>
        <div className="canvas-field">
          <span>颜色</span>
          <div className="canvas-swatches">
            {COLOR_PRESETS.map((c) => (
              <button
                key={c.value || 'default'}
                type="button"
                className={cls('canvas-swatch', node.color === c.value && 'is-active', !c.value && 'canvas-swatch--default')}
                style={c.value ? { background: c.value } : undefined}
                title={c.label}
                aria-label={`颜色：${c.label}`}
                onClick={() => patchSelectedNode({ color: c.value }, { history: true })}
              />
            ))}
            <input
              type="color"
              className="canvas-color-input"
              aria-label="自定义颜色"
              value={node.color || '#eaa23a'}
              onFocus={beginFieldEdit}
              onChange={(e) => patchSelectedNode({ color: e.target.value }, { history: false })}
              onBlur={endFieldEdit}
            />
          </div>
        </div>
        <label className="canvas-field">
          <span>关联 ref_id</span>
          <TextInput
            value={node.ref_id ?? ''}
            placeholder="资产 / 分镜 / 关键帧 / 视频 / 工作流 ID"
            onFocus={beginFieldEdit}
            onChange={(e) => patchSelectedNode({ ref_id: e.target.value.trim() || null }, { history: false })}
            onBlur={endFieldEdit}
          />
        </label>
        {node.type === 'text' || node.type === 'note' || node.type === 'script' || node.type === 'card' ? (
          <label className="canvas-field">
            <span>正文</span>
            <Textarea
              rows={node.type === 'script' ? 8 : 4}
              value={String(node.data.text ?? '')}
              placeholder="节点正文…"
              onFocus={beginFieldEdit}
              onChange={(e) => patchSelectedNodeData({ text: e.target.value }, { history: false })}
              onBlur={endFieldEdit}
            />
          </label>
        ) : null}
        <label className="canvas-field">
          <span>备注</span>
          <Textarea
            rows={3}
            value={String(node.data.note ?? '')}
            placeholder="给这个节点补充说明…"
            onFocus={beginFieldEdit}
            onChange={(e) => patchSelectedNodeData({ note: e.target.value }, { history: false })}
            onBlur={endFieldEdit}
          />
        </label>
        <Checkbox
          checked={node.collapsed}
          onChange={(checked) => patchSelectedNode({ collapsed: checked }, { history: true })}
          label="折叠节点"
        />
        {nodeActions.length ? (
          <div className="canvas-panel__section">
            <div className="canvas-panel__section-title">操作</div>
            <div className="canvas-panel__actions">
              {nodeActions.map((a) => (
                <Button key={a.key} size="sm" variant="secondary" icon={a.icon} onClick={a.onSelect}>
                  {a.label}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="canvas-panel__actions">
          <Button size="sm" variant="danger" icon="trash" onClick={() => deleteNodeById(node.id)}>
            删除节点
          </Button>
        </div>
        <div className="canvas-panel__meta">
          ID {node.id} · x {Math.round(node.x)} y {Math.round(node.y)} · {Math.round(node.w)}×{Math.round(node.h)}
        </div>
      </div>
    </div>
    )
  }

  const renderEdgeInspector = (edge: CanvasEdge): JSX.Element => {
    const fromNode = nodeMap.get(edge.from)
    const toNode = nodeMap.get(edge.to)
    const arrow = edge.style?.arrow !== false
    const dashed = edge.style?.dashed === true
    return (
      <div className="canvas-panel">
        <div className="canvas-panel__head">
          <span className="canvas-panel__title">
            <Icon name="link" size={14} /> 连线属性
          </span>
          <button type="button" className="canvas-panel__close" aria-label="取消选择" onClick={() => setEdgeSelection(null)}>
            <Icon name="x" size={14} />
          </button>
        </div>
        <div className="canvas-panel__body">
          <div className="canvas-panel__hint">
            {fromNode?.title || edge.from} → {toNode?.title || edge.to}
          </div>
          <label className="canvas-field">
            <span>标签</span>
            <TextInput
              value={edge.label}
              placeholder="可选：说明这条连线"
              onFocus={beginFieldEdit}
              onChange={(e) => updateEdgeById(edge.id, { label: e.target.value }, { history: false })}
              onBlur={endFieldEdit}
            />
          </label>
          <Checkbox
            checked={arrow}
            onChange={(checked) => updateEdgeById(edge.id, { style: { ...edge.style, arrow: checked } }, { history: true })}
            label="显示箭头"
          />
          <Checkbox
            checked={dashed}
            onChange={(checked) => updateEdgeById(edge.id, { style: { ...edge.style, dashed: checked } }, { history: true })}
            label="虚线"
          />
          <div className="canvas-panel__actions">
            <Button
              size="sm"
              variant="danger"
              icon="trash"
              onClick={() => {
                mutateDoc((d) => ({ ...d, edges: d.edges.filter((e) => e.id !== edge.id) }))
                setEdgeSelection(null)
              }}
            >
              删除连线
            </Button>
          </div>
          <div className="canvas-panel__meta">
            {edge.from} → {edge.to}
          </div>
        </div>
      </div>
    )
  }

  const renderMultiInspector = (): JSX.Element => {
    const selectedNodes = doc ? doc.nodes.filter((n) => selectedIds.has(n.id)) : []
    const segCount = selectedNodes.filter((n) => n.type === 'segment' && resolveSegment(n)).length
    const assetCount = selectedNodes.filter((n) => n.type === 'asset' && n.ref_id).length
    return (
    <div className="canvas-panel">
      <div className="canvas-panel__head">
        <span className="canvas-panel__title">
          <Icon name="sliders" size={14} /> 已选 {selectedIds.size} 个节点
        </span>
        <button type="button" className="canvas-panel__close" aria-label="取消选择" onClick={() => setNodeSelection([])}>
          <Icon name="x" size={14} />
        </button>
      </div>
      <div className="canvas-panel__body">
        <div className="canvas-field">
          <span>批量颜色</span>
          <div className="canvas-swatches">
            {COLOR_PRESETS.map((c) => (
              <button
                key={c.value || 'default'}
                type="button"
                className={cls('canvas-swatch', !c.value && 'canvas-swatch--default')}
                style={c.value ? { background: c.value } : undefined}
                title={c.label}
                aria-label={`颜色：${c.label}`}
                onClick={() => applyColorToSelection(c.value)}
              />
            ))}
          </div>
        </div>
        <div className="canvas-panel__hint">拖拽任意一个选中节点可整体移动；按住 Shift 点击可增减选择。</div>
        {segCount > 0 ? (
          <div className="canvas-panel__section">
            <div className="canvas-panel__section-title">批量生成（{segCount} 个分镜段）</div>
            <div className="canvas-panel__actions">
              <Button
                size="sm"
                variant="secondary"
                icon="image"
                onClick={() => requestBulkGenerate('keyframes')}
                disabled={bulkBusy}
              >
                生成关键帧
              </Button>
              <Button
                size="sm"
                variant="secondary"
                icon="video"
                onClick={() => requestBulkGenerate('video')}
                disabled={bulkBusy}
              >
                生成视频
              </Button>
            </div>
          </div>
        ) : null}
        {assetCount > 0 ? (
          <div className="canvas-panel__section">
            <div className="canvas-panel__section-title">批量生成（{assetCount} 个资产）</div>
            <div className="canvas-panel__actions">
              <Button
                size="sm"
                variant="secondary"
                icon="user"
                onClick={() => requestBulkGenerate('assets')}
                disabled={bulkBusy}
              >
                生成资产
              </Button>
            </div>
          </div>
        ) : null}
        <div className="canvas-panel__actions">
          <Button size="sm" variant="danger" icon="trash" onClick={deleteSelection}>
            删除所选
          </Button>
        </div>
      </div>
    </div>
    )
  }

  return (
    <div className="canvas-page">
      <div className="canvas-head">
        <div className="canvas-head__left">
          <div className="canvas-head__title">
            <Icon name="grid" size={18} />
            <h1>无限画布</h1>
            {project ? (
              <Badge tone="neutral" size="sm">
                {project.title}
              </Badge>
            ) : null}
            {loadState === 'ready' && doc ? (
              <span className="canvas-head__meta">
                节点 {doc.nodes.length} · 连线 {doc.edges.length}
              </span>
            ) : null}
          </div>
          <div className="canvas-head__sub">
            自由编排项目资产、分镜、关键帧、视频与工作流 · 空格 / 中键 / 右键拖拽平移 · 滚轮缩放
          </div>
        </div>
        <div className="canvas-head__actions">
          <Badge tone={saveTone} dot title={saveError || undefined}>
            {saveLabel}
          </Badge>
          <IconButton
            icon="save"
            label={saveState === 'error' ? '重试保存' : '立即保存'}
            size="sm"
            onClick={() => (saveState === 'error' ? retrySave() : void saveNow())}
            disabled={!dirty || saveState === 'saving' || saveState === 'conflict'}
          />
          <Button size="sm" variant="secondary" icon="undo" onClick={undo} disabled={!canUndo}>
            撤销
          </Button>
          <Button size="sm" variant="secondary" icon="rotate" onClick={redo} disabled={!canRedo}>
            重做
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="list"
            onClick={selectAllNodes}
            disabled={!doc || doc.nodes.length === 0}
            title="全选所有节点 (Ctrl+A)；Shift 点击可增减选择"
          >
            全选
          </Button>
          <Button size="sm" variant="secondary" icon="trash" onClick={deleteSelection} disabled={!hasSelection}>
            删除
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="maximize"
            onClick={() => fitNodes(docRef.current?.nodes ?? [])}
            disabled={loadState !== 'ready'}
          >
            适应
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="layers"
            onClick={() => void handleLoadMaterials()}
            disabled={loadState !== 'ready'}
          >
            载入项目素材
          </Button>
          <Button
            size="sm"
            variant={libOpen ? 'soft' : 'secondary'}
            icon="list"
            onClick={() => setLibOpen((v) => !v)}
          >
            素材库
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="sparkles"
            onClick={askAi}
            disabled={loadState !== 'ready'}
            title="把当前选中节点 / 项目信息写入 manju.canvas.context 并派发事件，供 AI 助手读取"
          >
            问 AI
          </Button>
        </div>
      </div>

      {loadState === 'error' ? (
        <div className="canvas-error">
          <ErrorCard
            error={loadError ?? { message: '画布加载失败' }}
            title="画布加载失败"
            onRetry={() => void loadDoc()}
            actions={
              <Button size="sm" variant="secondary" icon="folder" onClick={() => (window.location.hash = `#/p/${pid}`)}>
                返回项目
              </Button>
            }
          />
          <div className="canvas-error__hint">
            画布文档来自 <code>GET /api/projects/{pid}/canvas</code>。接口不可用时不会创建空文档或伪造保存成功。
          </div>
        </div>
      ) : (
        <div className="canvas-layout">
          <div
            ref={stageRef}
            className={cls(
              'canvas-stage',
              spaceHeld && 'is-space',
              interaction?.kind === 'pan' && 'is-panning',
              interaction?.kind === 'drag' && 'is-dragging',
            )}
            style={{
              backgroundSize: `${24 * view.zoom}px ${24 * view.zoom}px`,
              backgroundPosition: `${view.x}px ${view.y}px`,
            }}
            onPointerDown={onStagePointerDown}
            onPointerMove={(e) => {
              const p = clientToWorld(e.clientX, e.clientY)
              const next = { x: Math.round(p.x), y: Math.round(p.y) }
              const prev = cursorRef.current
              if (!prev || prev.x !== next.x || prev.y !== next.y) {
                cursorRef.current = next
                setCursorWorld(next)
              }
            }}
            onPointerLeave={() => {
              cursorRef.current = null
              setCursorWorld(null)
            }}
            onContextMenu={(e) => e.preventDefault()}
            onAuxClick={(e) => e.preventDefault()}
          >
            {loadState === 'loading' || !doc ? (
              <div className="canvas-loading">
                <Spinner size={20} label="读取画布" />
                <span>读取画布文档…</span>
              </div>
            ) : (
              <>
                <div
                  className="canvas-world"
                  style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}
                >
                  <svg className="canvas-edges" aria-hidden="true">
                    <defs>
                      <marker
                        id="canvas-arrow"
                        markerWidth="7"
                        markerHeight="7"
                        refX="7"
                        refY="3.5"
                        orient="auto"
                        markerUnits="strokeWidth"
                      >
                        <path d="M0,0 L7,3.5 L0,7 Z" className="canvas-arrow__fill" />
                      </marker>
                      <marker
                        id="canvas-arrow-selected"
                        markerWidth="7"
                        markerHeight="7"
                        refX="7"
                        refY="3.5"
                        orient="auto"
                        markerUnits="strokeWidth"
                      >
                        <path d="M0,0 L7,3.5 L0,7 Z" className="canvas-arrow__fill canvas-arrow__fill--selected" />
                      </marker>
                    </defs>
                    {doc.edges.map((edge) => {
                      const from = nodeMap.get(edge.from)
                      const to = nodeMap.get(edge.to)
                      if (!from || !to) return null
                      const geo = edgeGeometry(from, to, edge.from_port, edge.to_port)
                      const selected = edge.id === selectedEdgeId
                      const arrow = edge.style?.arrow !== false
                      const dashed = edge.style?.dashed === true
                      return (
                        <g key={edge.id} className={cls('canvas-edge', selected && 'is-selected')}>
                          <path
                            className="canvas-edge__hit"
                            d={geo.d}
                            onPointerDown={(ev) => {
                              if (ev.button !== 0) return
                              ev.stopPropagation()
                              setEdgeSelection(edge.id)
                              setNodeSelection([])
                            }}
                          />
                          <path
                            className={cls(
                              'canvas-edge__line',
                              selected && 'is-selected',
                              dashed && 'is-dashed',
                            )}
                            d={geo.d}
                            markerEnd={arrow ? (selected ? 'url(#canvas-arrow-selected)' : 'url(#canvas-arrow)') : undefined}
                          />
                          {edge.label ? (
                            <g
                              className="canvas-edge__label"
                              transform={`translate(${geo.midX}, ${geo.midY})`}
                            >
                              <rect
                                x={-labelWidth(edge.label) / 2}
                                y={-9}
                                width={labelWidth(edge.label)}
                                height={18}
                                rx={9}
                              />
                              <text x={0} y={4} textAnchor="middle">
                                {edge.label}
                              </text>
                            </g>
                          ) : null}
                        </g>
                      )
                    })}
                    {tempLinkPath ? <path className="canvas-edge__temp" d={tempLinkPath} /> : null}
                  </svg>

                  {orderedNodes.map((node) => (
                    <CanvasNodeView
                      key={node.id}
                      node={node}
                      selected={selectedIds.has(node.id)}
                      editing={editingNodeId === node.id}
                      actions={buildNodeActions(node)}
                      onPointerDown={onNodePointerDown}
                      onPortPointerDown={onPortPointerDown}
                      onDoubleClickTitle={onDoubleClickTitle}
                      onNodeDoubleClick={onNodeDoubleClick}
                      onTitleCommit={onTitleCommit}
                      onTitleCancel={onTitleCancel}
                      onDelete={(n) => deleteNodeById(n.id)}
                      onToggleCollapse={onToggleCollapse}
                    />
                  ))}

                  {marquee ? (
                    <div
                      className="canvas-marquee"
                      style={{
                        left: marquee.x,
                        top: marquee.y,
                        width: marquee.w,
                        height: marquee.h,
                      }}
                    />
                  ) : null}
                </div>

                {doc.nodes.length === 0 ? (
                  <div className="canvas-empty" onPointerDown={(e) => e.stopPropagation()}>
                    <EmptyState
                      icon="grid"
                      title="画布还是空的"
                      description="从右侧素材库添加项目资产、分镜段、关键帧、视频片段、工作流，或新建文本 / 备注 / 分组；也可以一键把当前项目素材铺开。拖拽节点端口建立连线，双击标题编辑。"
                      action={
                        <Button variant="primary" icon="layers" onClick={() => void handleLoadMaterials()} disabled={libLoading}>
                          载入项目素材
                        </Button>
                      }
                      secondary={
                        <Button
                          variant="secondary"
                          icon="fileText"
                          onClick={() => addNode({ type: 'note', title: '备注' })}
                        >
                          新建备注
                        </Button>
                      }
                    />
                  </div>
                ) : null}

                {saveState === 'conflict' ? (
                  <div className="canvas-banner canvas-banner--danger" onPointerDown={(e) => e.stopPropagation()}>
                    <Icon name="alertTriangle" size={15} />
                    <span>
                      版本冲突：文档已被其他操作更新，自动保存已暂停。重新加载会丢弃本地未保存的改动。
                      {saveError ? `（${saveError}）` : ''}
                    </span>
                    <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadDoc()}>
                      重新加载
                    </Button>
                  </div>
                ) : null}

                {saveState === 'error' ? (
                  <div className="canvas-banner" onPointerDown={(e) => e.stopPropagation()}>
                    <Icon name="alertTriangle" size={15} />
                    <span>保存失败：{saveError}</span>
                    <Button size="sm" variant="secondary" icon="refresh" onClick={retrySave}>
                      重试保存
                    </Button>
                  </div>
                ) : null}

                {selectedIds.size > 0 ? (
                  <div
                    style={{ position: 'absolute', left: 12, right: 220, bottom: 46, zIndex: 7 }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onWheelCapture={(e) => e.stopPropagation()}
                  >
                    <BatchBar
                      count={selectedIds.size}
                      total={doc.nodes.length}
                      label="个节点"
                      names={
                        selectedNodes
                          .slice(0, 6)
                          .map((n) => n.title || nodeTypeLabel(n.type))
                          .join('、') + (selectedIds.size > 6 ? ` 等 ${selectedIds.size} 个` : '')
                      }
                      actions={canvasBatchActions}
                      onClear={() => {
                        setNodeSelection([])
                        setEdgeSelection(null)
                      }}
                      onSelectAll={selectAllNodes}
                      allSelected={allNodesSelected}
                      someSelected={someNodesSelected}
                      sticky={false}
                      ariaLabel="画布节点批量操作"
                      hint={
                        jobsError
                          ? `关联任务读取失败（${jobsError.message}），取消 / 重试暂不可用；可稍后重试或刷新页面。`
                          : `关联任务：${relatedJobs.active.length} 个进行中 · ${relatedJobs.retryable.length} 个可重试${
                              relatedJobs.all.length ? ` · 共 ${relatedJobs.all.length} 个` : ''
                            }（按选中资产 / 分镜 / 关键帧 / 片段节点映射；Shift 点击节点可增减选择，Ctrl+A 全选）`
                      }
                    />
                  </div>
                ) : null}

                {selectedNode ? (
                  <div className="canvas-props" onPointerDown={(e) => e.stopPropagation()}>
                    {renderNodeInspector(selectedNode)}
                  </div>
                ) : selectedEdge ? (
                  <div className="canvas-props" onPointerDown={(e) => e.stopPropagation()}>
                    {renderEdgeInspector(selectedEdge)}
                  </div>
                ) : selectedIds.size > 1 ? (
                  <div className="canvas-props" onPointerDown={(e) => e.stopPropagation()}>
                    {renderMultiInspector()}
                  </div>
                ) : null}

                <div className="canvas-hud" onPointerDown={(e) => e.stopPropagation()}>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setZoomAtCenter(view.zoom / 1.2)}
                    aria-label="缩小"
                    title="缩小"
                  >
                    −
                  </Button>
                  <span className="canvas-hud__zoom" title="当前缩放">
                    {Math.round(view.zoom * 100)}%
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setZoomAtCenter(view.zoom * 1.2)}
                    aria-label="放大"
                    title="放大"
                  >
                    +
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setZoomAtCenter(1)} title="缩放到 100%">
                    100%
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="maximize"
                    onClick={() => fitNodes(doc.nodes)}
                    title="适应所有节点"
                  >
                    适应
                  </Button>
                </div>

                <div className="canvas-coords">
                  {cursorWorld ? `X ${cursorWorld.x} · Y ${cursorWorld.y}` : 'X — · Y —'} · 缩放{' '}
                  {Math.round(view.zoom * 100)}%
                </div>

                <div className="canvas-minimap-wrap" onPointerDown={(e) => e.stopPropagation()}>
                  <CanvasMinimap
                    nodes={doc.nodes}
                    view={view}
                    stageWidth={stageSize.w}
                    stageHeight={stageSize.h}
                    selectedIds={selectedIds}
                    onNavigate={(v) => applyView(v)}
                  />
                </div>
              </>
            )}
          </div>

          {libOpen ? (
            <aside className="canvas-library" aria-label="素材库">
              <div className="canvas-library__head">
                <div className="canvas-library__title">
                  <Icon name="layers" size={15} /> 素材库
                </div>
                <div className="canvas-library__head-actions">
                  <IconButton
                    icon="refresh"
                    label="重新加载素材"
                    size="sm"
                    onClick={() => void loadLibrary()}
                    disabled={libLoading}
                  />
                  <IconButton icon="chevronRight" label="收起素材库" size="sm" onClick={() => setLibOpen(false)} />
                </div>
              </div>
              <div className="canvas-library__tabs">
                <div className="canvas-library__tabs-inner">
                  {tabItems.map((it) => (
                    <button
                      key={it.key}
                      type="button"
                      className={cls('canvas-tab', libTab === it.key && 'is-active')}
                      onClick={() => setLibTab(it.key as LibTab)}
                    >
                      {it.label}
                      {it.count != null ? <span className="canvas-tab__count">{it.count}</span> : null}
                    </button>
                  ))}
                </div>
              </div>
              {libTab !== 'basic' ? (
                <div className="canvas-library__search">
                  <TextInput
                    value={libQuery}
                    placeholder="搜索素材…"
                    onChange={(e) => setLibQuery(e.target.value)}
                  />
                </div>
              ) : null}
              <div className="canvas-library__body">
                {libTab === 'basic' ? (
                  <div className="canvas-basic">
                    <button
                      type="button"
                      className="canvas-basic__btn"
                      onClick={() => addNode({ type: 'text', title: '文本' })}
                    >
                      <span className="canvas-basic__icon">
                        <Icon name="fileText" size={18} />
                      </span>
                      <span>
                        <strong>文本</strong>
                        <em>纯文本说明 / 台词</em>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="canvas-basic__btn"
                      onClick={() => addNode({ type: 'note', title: '备注' })}
                    >
                      <span className="canvas-basic__icon">
                        <Icon name="fileText" size={18} />
                      </span>
                      <span>
                        <strong>备注</strong>
                        <em>创作备注 / 待办</em>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="canvas-basic__btn"
                      onClick={() => addNode({ type: 'script', title: '脚本', data: { kind: 'script', text: '' } })}
                    >
                      <span className="canvas-basic__icon">
                        <Icon name="book" size={18} />
                      </span>
                      <span>
                        <strong>脚本</strong>
                        <em>粘贴剧本，解析为分镜段</em>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="canvas-basic__btn"
                      onClick={() => addNode({ type: 'group', title: '分组' })}
                    >
                      <span className="canvas-basic__icon">
                        <Icon name="grid" size={18} />
                      </span>
                      <span>
                        <strong>分组</strong>
                        <em>把相关节点圈在一起</em>
                      </span>
                    </button>
                    <div className="canvas-library__hint">
                      素材库中的项目资产、分镜、关键帧、视频片段和工作流只保存 <code>ref_id</code>；缩略图按现有素材接口实时读取。
                    </div>
                  </div>
                ) : libLoading ? (
                  <div className="canvas-library__loading">
                    <Spinner size={16} label="加载素材" /> 加载素材…
                  </div>
                ) : (
                  <>
                    {libErrors[libTab] ? (
                      <InlineNote tone="warn">
                        <div className="canvas-library__error">
                          <span>素材加载失败：{libErrors[libTab]}</span>
                          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void loadLibrary()}>
                            重试
                          </Button>
                        </div>
                      </InlineNote>
                    ) : null}
                    {filteredEntries.length ? (
                      <div className="canvas-lib-list">
                        {filteredEntries.map((entry) => (
                          <LibraryRow key={entry.key} entry={entry} onAdd={addFromEntry} />
                        ))}
                      </div>
                    ) : (
                      <div className="canvas-library__empty">
                        {libQuery.trim()
                          ? `没有匹配「${libQuery.trim()}」的素材`
                          : libLoaded
                            ? '这个分类下暂无素材'
                            : '尚未加载素材'}
                      </div>
                    )}
                  </>
                )}
              </div>
              <div className="canvas-library__foot">点击「+」添加节点；可在属性面板修改标题 / 颜色 / 类型 / 备注 / ref_id。</div>
            </aside>
          ) : null}
        </div>
      )}

      {parseTarget ? (
        <Modal
          open
          onClose={() => {
            if (!parseBusy) setParseTarget(null)
          }}
          title="解析为分镜"
          icon="book"
          size="md"
          dismissible={!parseBusy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setParseTarget(null)} disabled={parseBusy}>
                取消
              </Button>
              <Button
                variant="primary"
                icon="wand"
                loading={parseBusy}
                onClick={() => {
                  if (parseTarget) void applyParseScript(parseTarget.text, parseTarget.nodeId)
                }}
              >
                确认追加解析
              </Button>
            </>
          }
        >
          <p>
            第 1 集已有 <strong>{parseTarget.existing}</strong> 个分镜段。解析不会删除现有段表，新解析出的段会追加到后面。
          </p>
          <InlineNote tone="warn">
            如需替换现有段表，请到「剧本分镜」页手动选择替换并二次确认；本操作只追加，不覆盖已有段。
          </InlineNote>
          {parseError ? <InlineNote tone="danger">{parseError}</InlineNote> : null}
        </Modal>
      ) : null}

      {bulkRequest ? (
        <Modal
          open
          onClose={() => {
            if (!bulkBusy) setBulkRequest(null)
          }}
          title="批量生成确认"
          icon="zap"
          size="sm"
          dismissible={!bulkBusy}
          footer={
            <>
              <Button variant="secondary" onClick={() => setBulkRequest(null)} disabled={bulkBusy}>
                取消
              </Button>
              <Button
                variant="primary"
                icon="zap"
                loading={bulkBusy}
                onClick={() => {
                  if (bulkRequest) void executeBulk(bulkRequest)
                }}
              >
                确认入队 {bulkRequest.count} 项
              </Button>
            </>
          }
        >
          <p>
            将调用现有生成接口入队 GPU 任务（
            {bulkRequest.kind === 'keyframes' ? '关键帧生成' : bulkRequest.kind === 'video' ? '视频生成' : '资产生成'}）：
          </p>
          <ul className="canvas-bulk-list">
            {bulkRequest.kind === 'assets'
              ? bulkRequest.targets.map((t) => <li key={t.asset_id}>{t.asset_id}</li>)
              : bulkRequest.groups.map((g) => (
                  <li key={g.ep}>
                    第 {g.ep} 集：段 {g.segs.join('、')}
                  </li>
                ))}
          </ul>
          <InlineNote tone="warn">
            本次超过 3 个目标，需要二次确认；入队后可在底部任务队列查看进度。
          </InlineNote>
        </Modal>
      ) : null}
    </div>
  )
}
