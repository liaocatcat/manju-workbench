import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { ApiError, errorText, isApiError, isMissingEndpoint, mediaPath } from '../api/client'
import { isDemoProjectId } from '../api/demoData'
import { listClips } from '../api/endpoints'
import type { Clip } from '../api/types'
import {
  DEFAULT_CARD_FADE,
  DEFAULT_CARD_STYLE,
  buildSrt,
  cardsOps,
  exportSubtitlesSrt,
  getCards,
  getSubtitles,
  importSrtText,
  newCardId,
  newCueId,
  saveCards,
  saveSubtitles,
  subtitlesFromSegments,
  subtitlesOps,
  validateCardDoc,
  validateSubtitleDoc,
  type CardOp,
  type CardStyle,
  type CardsDoc,
  type CardsResp,
  type SubtitleCard,
  type SubtitleCue,
  type SubtitleDoc,
  type SubtitleOp,
  type SubtitleStyle,
  type SubtitlesResp,
  type ValidationResult,
} from '../api/subtitles'
import { useApp } from '../state/AppContext'
import { useRoute, buildHash, navigate } from '../lib/router'
import { cls } from '../lib/format'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  Field,
  IconButton,
  InlineNote,
  Modal,
  NumberInput,
  Select,
  SkeletonTable,
  Tabs,
  TextInput,
  Textarea,
} from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'
import { PreviewStage, fmtPreviewTime, type PreviewSource } from '../components/subs/PreviewStage'
import { SubtitleOverlay } from '../components/subs/SubtitleOverlay'
import { CardOverlay } from '../components/subs/CardOverlay'
import { SubTimeline, type TimelineBlock } from '../components/subs/SubTimeline'
import '../styles/subtitles.css'

type TabKey = 'subtitles' | 'cards'

const KIND_OPTIONS = [
  { value: 'character', label: '角色卡 character' },
  { value: 'scene', label: '场景卡 scene' },
  { value: 'text', label: '文本卡 text' },
]

const ALIGN_OPTIONS = [
  { value: 'left', label: '左对齐' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '右对齐' },
]

const POSITION_OPTIONS = [
  { value: 'bottom', label: '底部 bottom' },
  { value: 'middle', label: '中部 middle' },
  { value: 'top', label: '顶部 top' },
]

const ALIGNMENT_OPTIONS = [
  { value: '1', label: '1 · 左下' },
  { value: '2', label: '2 · 下中' },
  { value: '3', label: '3 · 右下' },
  { value: '4', label: '4 · 左中' },
  { value: '5', label: '5 · 中中' },
  { value: '6', label: '6 · 右中' },
  { value: '7', label: '7 · 左上' },
  { value: '8', label: '8 · 上中' },
  { value: '9', label: '9 · 右上' },
]

function toErr(e: unknown): ApiError {
  return isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function sortCues(cues: SubtitleCue[]): SubtitleCue[] {
  return [...cues].sort((a, b) => a.start - b.start || a.end - b.end)
}

/** Split selected cues into runs of consecutive entries (doc order = start order). */
function consecutiveSelectedRuns(cues: SubtitleCue[], selected: Set<string>): SubtitleCue[][] {
  const runs: SubtitleCue[][] = []
  let current: SubtitleCue[] = []
  for (const cue of cues) {
    if (selected.has(cue.id)) {
      current.push(cue)
    } else if (current.length) {
      runs.push(current)
      current = []
    }
  }
  if (current.length) runs.push(current)
  return runs
}

function cuePreview(cue: SubtitleCue): string {
  const text = cue.text.replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, 12) : '（空）'
}

function hexColor(value: string | undefined, fallback: string): string {
  const v = String(value ?? '').trim()
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v
  if (/^#[0-9a-fA-F]{3}$/.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`
  return fallback
}

function kindLabel(kind: string): string {
  return kind === 'character' ? '角色' : kind === 'scene' ? '场景' : kind === 'text' ? '文本' : kind || '卡片'
}

function kindTone(kind: string): 'accent' | 'info' | 'violet' | 'neutral' {
  return kind === 'character' ? 'violet' : kind === 'scene' ? 'info' : kind === 'text' ? 'accent' : 'neutral'
}

function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

/* ------------------------------------------------------------------ 小组件 */

function SaveStatus({
  saving,
  dirty,
  conflict,
  error,
  savedAt,
  errorCount,
}: {
  saving: boolean
  dirty: boolean
  conflict: ApiError | null
  error: ApiError | null
  savedAt: number | null
  errorCount: number
}): JSX.Element {
  if (conflict) return <Badge tone="danger" size="sm">保存冲突</Badge>
  if (saving) return <Badge tone="info" size="sm">保存中…</Badge>
  if (error) {
    return (
      <Badge tone="danger" size="sm" title={`${error.code}：${error.message}`}>
        保存失败
      </Badge>
    )
  }
  if (errorCount > 0) return <Badge tone="danger" size="sm">校验未通过</Badge>
  if (dirty) return <Badge tone="warn" size="sm">未保存</Badge>
  if (savedAt) {
    return (
      <Badge tone="success" size="sm" title={new Date(savedAt).toLocaleString('zh-CN')}>
        已保存 {new Date(savedAt).toLocaleTimeString('zh-CN', { hour12: false })}
      </Badge>
    )
  }
  return <Badge tone="neutral" size="sm">已加载</Badge>
}

function ValidationNotice({ result, kind }: { result: ValidationResult; kind: '字幕' | '卡片' }): JSX.Element | null {
  if (!result.errors.length && !result.warnings.length) return null
  const tone = result.errors.length ? 'danger' : 'warn'
  return (
    <InlineNote tone={tone} className="subs-validation">
      <div className="subs-validation__head">
        {kind}校验：{result.errors.length} 个错误 · {result.warnings.length} 个警告
        {result.errors.length ? '（修正错误后才会自动保存）' : ''}
      </div>
      <ul className="subs-validation-list">
        {result.errors.slice(0, 8).map((e, i) => (
          <li key={`e${i}`}>{e.message}</li>
        ))}
        {result.warnings.slice(0, 5).map((w, i) => (
          <li key={`w${i}`} className="is-warn">
            {w.message}
          </li>
        ))}
      </ul>
      {result.errors.length > 8 ? <div className="subs-validation__more">另有 {result.errors.length - 8} 个错误未列出</div> : null}
    </InlineNote>
  )
}

function ColorField({
  label,
  value,
  onChange,
  className,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  className?: string
}): JSX.Element {
  return (
    <Field label={label} className={className}>
      <div className="subs-color">
        <input
          type="color"
          value={hexColor(value, '#ffffff')}
          onChange={(e) => onChange(e.target.value.toUpperCase())}
          aria-label={`${label}取色`}
        />
        <TextInput value={value} onChange={(e) => onChange(e.target.value)} placeholder="#FFFFFF" aria-label={label} />
      </div>
    </Field>
  )
}

/* ------------------------------------------------------------------ 页面 */

export function SubtitlePage(): JSX.Element {
  const route = useRoute()
  const { projects, queue, toast } = useApp()
  const pid = route.segments[1] ?? ''
  const ep = Math.max(1, Number(route.query.get('ep') || '1') || 1)
  const demo = isDemoProjectId(pid)
  const project = projects.find((p) => p.id === pid) ?? null
  const scopeKey = `${pid}:${ep}`
  const scopeRef = useRef(scopeKey)
  scopeRef.current = scopeKey

  const [tab, setTab] = useState<TabKey>(() => (route.query.get('tab') === 'cards' ? 'cards' : 'subtitles'))
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)

  /* ---------------------------------------------------------- 字幕状态 */
  const [subsDoc, setSubsDoc] = useState<SubtitleDoc | null>(null)
  const [subsVersion, setSubsVersion] = useState(0)
  const [subsLoading, setSubsLoading] = useState(true)
  const [subsError, setSubsError] = useState<ApiError | null>(null)
  const [subsDirty, setSubsDirty] = useState(false)
  const [subsSaving, setSubsSaving] = useState(false)
  const [subsConflict, setSubsConflict] = useState<ApiError | null>(null)
  const [subsSaveError, setSubsSaveError] = useState<ApiError | null>(null)
  const [subsSavedAt, setSubsSavedAt] = useState<number | null>(null)
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null)
  const [shift, setShift] = useState(0.1)
  const subsDocRef = useRef<SubtitleDoc | null>(null)
  const subsSavingRef = useRef(false)
  const subsVersionRef = useRef(0)

  /* ---------------------------------------------------------- 卡片状态 */
  const [cardsDoc, setCardsDoc] = useState<CardsDoc | null>(null)
  const [cardsVersion, setCardsVersion] = useState(0)
  const [cardsLoading, setCardsLoading] = useState(true)
  const [cardsError, setCardsError] = useState<ApiError | null>(null)
  const [cardsDirty, setCardsDirty] = useState(false)
  const [cardsSaving, setCardsSaving] = useState(false)
  const [cardsConflict, setCardsConflict] = useState<ApiError | null>(null)
  const [cardsSaveError, setCardsSaveError] = useState<ApiError | null>(null)
  const [cardsSavedAt, setCardsSavedAt] = useState<number | null>(null)
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const cardsDocRef = useRef<CardsDoc | null>(null)
  const cardsSavingRef = useRef(false)
  const cardsVersionRef = useRef(0)

  /* ---------------------------------------------------------- 片段视频 */
  const [clips, setClips] = useState<Clip[]>([])
  const [clipsLoading, setClipsLoading] = useState(true)
  const [clipsError, setClipsError] = useState<ApiError | null>(null)

  /* ---------------------------------------------------------- 导入 SRT */
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const [importError, setImportError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState<string | null>(null)
  const batchBusyRef = useRef(false)

  useShellScope(
    project
      ? {
          profile: project.profile,
          content_rating: project.content_rating,
          style: project.style,
          scopeLabel: tab === 'cards' ? '悬浮卡片' : '字幕台',
        }
      : null,
  )

  /* ---------------------------------------------------------- 派生数据 */
  const sources = useMemo<PreviewSource[]>(() => {
    if (!pid) return []
    const bySeg = new Map<string, Clip>()
    for (const c of clips) {
      if (Number(c.ep) !== ep) continue
      const dur = Number(c.duration_sec)
      if (!(dur > 0)) continue
      const url = mediaPath(c.video_path, pid)
      if (!url) continue
      const key = String(c.segment_id ?? `seg-${c.seg ?? c.id}`)
      const prev = bySeg.get(key)
      if (!prev || Number(c.version ?? 0) > Number(prev.version ?? 0)) bySeg.set(key, c)
    }
    return [...bySeg.values()]
      .sort((a, b) => Number(a.seg ?? 0) - Number(b.seg ?? 0))
      .map((c) => {
        const url = mediaPath(c.video_path, pid) as string
        const segLabel = c.seg_code
          ? String(c.seg_code)
          : c.seg != null
            ? `seg${String(c.seg).padStart(3, '0')}`
            : '片段'
        return { id: c.id, url, duration: Number(c.duration_sec), label: `${segLabel} · v${c.version ?? 1}` }
      })
  }, [clips, ep, pid])

  const clipDuration = useMemo(() => sources.reduce((sum, s) => sum + s.duration, 0), [sources])
  const subsEnd = useMemo(
    () => (subsDoc?.cues ?? []).reduce((max, c) => (Number.isFinite(c.end) ? Math.max(max, c.end) : max), 0),
    [subsDoc],
  )
  const cardsEnd = useMemo(
    () => (cardsDoc?.cards ?? []).reduce((max, c) => (Number.isFinite(c.end) ? Math.max(max, c.end) : max), 0),
    [cardsDoc],
  )
  const timelineDuration = Math.max(5, clipDuration, subsEnd, cardsEnd) + 0.5

  const subsValidation = useMemo(() => validateSubtitleDoc(subsDoc), [subsDoc])
  const cardsValidation = useMemo(() => validateCardDoc(cardsDoc), [cardsDoc])
  const subsErrorIds = useMemo(
    () => new Set(subsValidation.errors.map((e) => e.id).filter((id): id is string => Boolean(id))),
    [subsValidation],
  )
  const cardsErrorIds = useMemo(
    () => new Set(cardsValidation.errors.map((e) => e.id).filter((id): id is string => Boolean(id))),
    [cardsValidation],
  )

  const selectedCard = useMemo(
    () => (cardsDoc?.cards ?? []).find((c) => c.id === selectedCardId) ?? null,
    [cardsDoc, selectedCardId],
  )

  /* ---------------------------------------------------------- 批量选择 */
  const cueIds = useMemo(() => (subsDoc?.cues ?? []).map((c) => c.id), [subsDoc])
  const cardIds = useMemo(() => (cardsDoc?.cards ?? []).map((c) => c.id), [cardsDoc])
  const cueSel = useBatchSelection(cueIds)
  const cardSel = useBatchSelection(cardIds)
  const {
    selected: cueSelected,
    selectedIds: cueSelectedIds,
    toggle: toggleCue,
    selectAll: selectAllCues,
    clear: clearCueSelection,
    setSelected: setCueSelected,
    allSelected: allCuesSelected,
    someSelected: someCuesSelected,
  } = cueSel
  const {
    selected: cardSelected,
    selectedIds: cardSelectedIds,
    toggle: toggleCard,
    selectAll: selectAllCards,
    clear: clearCardSelection,
    setSelected: setCardSelected,
    allSelected: allCardsSelected,
    someSelected: someCardsSelected,
  } = cardSel

  const cueBlocks = useMemo<TimelineBlock[]>(
    () =>
      (subsDoc?.cues ?? []).map((c, i) => {
        const text = c.text.replace(/\s+/g, ' ').trim()
        return {
          id: c.id,
          start: c.start,
          end: c.end,
          label: text ? `${i + 1}. ${text.slice(0, 24)}` : `${i + 1}. （空）`,
          selected: c.id === selectedCueId,
          invalid: subsErrorIds.has(c.id),
        }
      }),
    [subsDoc, selectedCueId, subsErrorIds],
  )

  const cardBlocks = useMemo<TimelineBlock[]>(
    () =>
      (cardsDoc?.cards ?? []).map((c, i) => ({
        id: c.id,
        start: c.start,
        end: c.end,
        label: `${c.title || `卡片 ${i + 1}`}${c.visible ? '' : '（隐藏）'}`,
        selected: c.id === selectedCardId,
        invalid: cardsErrorIds.has(c.id),
      })),
    [cardsDoc, selectedCardId, cardsErrorIds],
  )

  /* ---------------------------------------------------------- 载入 */
  const applySubs = useCallback((res: SubtitlesResp, savedAt: number | null) => {
    subsDocRef.current = res.doc
    subsVersionRef.current = res.version
    setSubsDoc(res.doc)
    setSubsVersion(res.version)
    setSubsDirty(false)
    setSubsConflict(null)
    setSubsSaveError(null)
    setSubsSavedAt(savedAt)
    setSelectedCueId((prev) => (prev && res.doc.cues.some((c) => c.id === prev) ? prev : null))
  }, [])

  const applyCards = useCallback((res: CardsResp, savedAt: number | null) => {
    cardsDocRef.current = res.doc
    cardsVersionRef.current = res.version
    setCardsDoc(res.doc)
    setCardsVersion(res.version)
    setCardsDirty(false)
    setCardsConflict(null)
    setCardsSaveError(null)
    setCardsSavedAt(savedAt)
    setSelectedCardId((prev) => (prev && res.doc.cards.some((c) => c.id === prev) ? prev : null))
  }, [])

  const loadSubtitles = useCallback(async () => {
    if (!pid || demo) return
    const key = `${pid}:${ep}`
    setSubsLoading(true)
    setSubsError(null)
    try {
      const res = await getSubtitles(pid, ep)
      if (scopeRef.current !== key) return
      applySubs(res, null)
    } catch (e) {
      if (scopeRef.current !== key) return
      setSubsError(toErr(e))
    } finally {
      if (scopeRef.current === key) setSubsLoading(false)
    }
  }, [pid, ep, demo, applySubs])

  const loadCards = useCallback(async () => {
    if (!pid || demo) return
    const key = `${pid}:${ep}`
    setCardsLoading(true)
    setCardsError(null)
    try {
      const res = await getCards(pid, ep)
      if (scopeRef.current !== key) return
      applyCards(res, null)
    } catch (e) {
      if (scopeRef.current !== key) return
      setCardsError(toErr(e))
    } finally {
      if (scopeRef.current === key) setCardsLoading(false)
    }
  }, [pid, ep, demo, applyCards])

  const loadClips = useCallback(async () => {
    if (!pid || demo) return
    setClipsLoading(true)
    setClipsError(null)
    try {
      const items = await listClips(pid)
      if (scopeRef.current.split(':')[0] !== pid) return
      setClips(items)
    } catch (e) {
      if (scopeRef.current.split(':')[0] !== pid) return
      setClipsError(toErr(e))
    } finally {
      if (scopeRef.current.split(':')[0] === pid) setClipsLoading(false)
    }
  }, [pid, demo])

  /* 切换项目/集：清空旧文档并重新读取 */
  useEffect(() => {
    const enabled = Boolean(pid) && !demo
    setTime(0)
    setPlaying(false)
    setSelectedCueId(null)
    setSelectedCardId(null)
    setShift(0.1)
    setBusy(null)
    setBatchBusy(null)
    batchBusyRef.current = false
    clearCueSelection()
    clearCardSelection()

    subsDocRef.current = null
    subsSavingRef.current = false
    subsVersionRef.current = 0
    setSubsDoc(null)
    setSubsVersion(0)
    setSubsDirty(false)
    setSubsSaving(false)
    setSubsConflict(null)
    setSubsSaveError(null)
    setSubsSavedAt(null)
    setSubsError(null)
    setSubsLoading(enabled)

    cardsDocRef.current = null
    cardsSavingRef.current = false
    cardsVersionRef.current = 0
    setCardsDoc(null)
    setCardsVersion(0)
    setCardsDirty(false)
    setCardsSaving(false)
    setCardsConflict(null)
    setCardsSaveError(null)
    setCardsSavedAt(null)
    setCardsError(null)
    setCardsLoading(enabled)

    setClips([])
    setClipsError(null)
    setClipsLoading(enabled)

    if (!enabled) return
    void loadSubtitles()
    void loadCards()
    void loadClips()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, ep, demo])

  /* ---------------------------------------------------------- 保存：字幕 */
  const saveSubsNow = useCallback(
    async (force = false): Promise<boolean> => {
      const cur = subsDocRef.current
      if (!cur || !pid || demo) return false
      if (subsSavingRef.current) return false
      const validation = validateSubtitleDoc(cur)
      if (validation.errors.length > 0) {
        toast('字幕校验未通过', { tone: 'warn', detail: '修正红色错误后再保存' })
        return false
      }
      subsSavingRef.current = true
      setSubsSaving(true)
      setSubsSaveError(null)
      const key = `${pid}:${ep}`
      const payload: SubtitleDoc = { ...cur, cues: sortCues(cur.cues) }
      try {
        const res = await saveSubtitles(pid, ep, payload, force ? undefined : subsVersionRef.current)
        if (scopeRef.current !== key) return true
        if (res.version > 0) {
          subsVersionRef.current = res.version
          setSubsVersion(res.version)
        }
        setSubsConflict(null)
        setSubsSavedAt(Date.now())
        if (subsDocRef.current === cur) {
          subsDocRef.current = res.doc
          setSubsDoc(res.doc)
          setSubsDirty(false)
        }
        return true
      } catch (e) {
        if (scopeRef.current !== key) return false
        const err = toErr(e)
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          setSubsConflict(err)
          toast('字幕保存冲突', { tone: 'warn', detail: '文档已被其他操作修改：可载入最新或覆盖保存' })
        } else {
          setSubsSaveError(err)
          toast('字幕保存失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
        }
        return false
      } finally {
        if (scopeRef.current === key) {
          subsSavingRef.current = false
          setSubsSaving(false)
        }
      }
    },
    [pid, ep, demo, toast],
  )

  useEffect(() => {
    if (!subsDoc || !subsDirty || subsSaving || subsConflict || subsSaveError || subsValidation.errors.length > 0) return
    const timer = window.setTimeout(() => {
      void saveSubsNow()
    }, 1400)
    return () => window.clearTimeout(timer)
  }, [subsDoc, subsDirty, subsSaving, subsConflict, subsSaveError, subsValidation.errors.length, saveSubsNow])

  const mutateSubs = useCallback((fn: (doc: SubtitleDoc) => SubtitleDoc) => {
    if (batchBusyRef.current) return
    const cur = subsDocRef.current
    if (!cur) return
    const next = fn(cur)
    subsDocRef.current = next
    setSubsDoc(next)
    setSubsDirty(true)
    setSubsSaveError(null)
  }, [])

  const updateCue = (id: string, patch: Partial<Pick<SubtitleCue, 'start' | 'end' | 'text' | 'speaker'>>) => {
    mutateSubs((doc) => ({ ...doc, cues: doc.cues.map((c) => (c.id === id ? { ...c, ...patch } : c)) }))
  }

  const setStyle = (patch: Partial<SubtitleStyle>) => {
    mutateSubs((doc) => ({ ...doc, style: { ...doc.style, ...patch } }))
  }

  const addCue = () => {
    const start = round3(Math.max(0, Math.min(time, timelineDuration)))
    const cue: SubtitleCue = { id: newCueId(), start, end: round3(start + 2.5), text: '新字幕', speaker: '' }
    mutateSubs((doc) => ({ ...doc, cues: sortCues([...doc.cues, cue]) }))
    setSelectedCueId(cue.id)
    toast('已添加字幕', { tone: 'info', detail: `从 ${start.toFixed(2)}s 开始` })
  }

  const deleteCue = (id: string) => {
    const cue = subsDocRef.current?.cues.find((c) => c.id === id)
    if (cue && cue.text.trim() && !window.confirm(`删除字幕「${cue.text.replace(/\s+/g, ' ').slice(0, 24)}」？`)) return
    mutateSubs((doc) => ({ ...doc, cues: doc.cues.filter((c) => c.id !== id) }))
    setSelectedCueId((prev) => (prev === id ? null : prev))
  }

  const splitCue = (cue: SubtitleCue) => {
    const chars = Array.from(cue.text ?? '')
    if (chars.length < 2) {
      toast('文本太短，无法分割', { tone: 'warn' })
      return
    }
    const at = time > cue.start + 0.05 && time < cue.end - 0.05 ? time : (cue.start + cue.end) / 2
    const cutAt = round3(at)
    if (!(cutAt > cue.start && cutAt < cue.end)) {
      toast('无法分割', { tone: 'warn', detail: '分割点必须落在字幕时间范围内' })
      return
    }
    const ratio = (cutAt - cue.start) / (cue.end - cue.start)
    let cut = Math.min(chars.length - 1, Math.max(1, Math.round(chars.length * ratio)))
    const ok = (i: number) => chars.slice(0, i).join('').trim().length > 0 && chars.slice(i).join('').trim().length > 0
    if (!ok(cut)) {
      let found = -1
      for (let i = 1; i < chars.length; i += 1) {
        if (ok(i)) {
          found = i
          break
        }
      }
      if (found < 0) {
        toast('文本太短，无法分割', { tone: 'warn' })
        return
      }
      cut = found
    }
    const first: SubtitleCue = { ...cue, end: cutAt, text: chars.slice(0, cut).join('').trimEnd() }
    const second: SubtitleCue = { ...cue, id: newCueId(), start: cutAt, text: chars.slice(cut).join('').trimStart() }
    mutateSubs((doc) => {
      const next: SubtitleCue[] = []
      for (const c of doc.cues) {
        if (c.id === cue.id) next.push(first, second)
        else next.push(c)
      }
      return { ...doc, cues: sortCues(next) }
    })
    setSelectedCueId(first.id)
    toast('已分割字幕', { tone: 'success', detail: `分割点 ${cutAt.toFixed(2)}s` })
  }

  const hasNextCue = (cue: SubtitleCue): boolean =>
    (subsDocRef.current?.cues ?? []).some((c) => c.id !== cue.id && c.start >= cue.start)

  const mergeCue = (cue: SubtitleCue) => {
    const cues = subsDocRef.current?.cues ?? []
    const next = cues
      .filter((c) => c.id !== cue.id && c.start >= cue.start)
      .sort((a, b) => a.start - b.start)[0]
    if (!next) {
      toast('没有可合并的下一条字幕', { tone: 'warn' })
      return
    }
    const merged: SubtitleCue = {
      id: cue.id,
      start: Math.min(cue.start, next.start),
      end: Math.max(cue.end, next.end),
      text: `${cue.text}\n${next.text}`,
      speaker: cue.speaker || next.speaker,
    }
    mutateSubs((doc) => ({
      ...doc,
      cues: sortCues(doc.cues.filter((c) => c.id !== cue.id && c.id !== next.id).concat(merged)),
    }))
    setSelectedCueId(merged.id)
    toast('已合并字幕', { tone: 'success' })
  }

  const sortCuesNow = () => {
    const cur = subsDocRef.current
    if (!cur) return
    const sorted = sortCues(cur.cues)
    const same = sorted.every((c, i) => c.id === cur.cues[i]?.id)
    if (same) {
      toast('已按开始时间排序', { tone: 'info' })
      return
    }
    mutateSubs((doc) => ({ ...doc, cues: sortCues(doc.cues) }))
    toast('已按开始时间排序', { tone: 'success' })
  }

  const shiftAll = (delta: number) => {
    const cur = subsDocRef.current
    if (!cur || !cur.cues.length || !Number.isFinite(delta) || delta === 0) return
    const minStart = Math.min(...cur.cues.map((c) => c.start))
    const effective = delta < 0 ? Math.max(delta, -minStart) : delta
    if (effective === 0) {
      toast('已到 0 秒，无法继续提前', { tone: 'warn' })
      return
    }
    mutateSubs((doc) => ({
      ...doc,
      cues: doc.cues.map((c) => ({
        ...c,
        start: round3(c.start + effective),
        end: round3(c.end + effective),
      })),
    }))
  }

  const onFromSegments = async () => {
    if (!pid || demo || busy) return
    if (subsSavingRef.current) {
      toast('正在保存字幕，请稍后再生成', { tone: 'warn' })
      return
    }
    const cur = subsDocRef.current
    if (cur && subsDirty) {
      if (!window.confirm('当前有未保存的字幕修改。继续将从段表重新生成并替换现有字幕，是否继续？')) return
      const saved = await saveSubsNow()
      if (!saved) return
    } else if (cur && cur.cues.length > 0) {
      if (!window.confirm('从段表生成会替换当前字幕，是否继续？')) return
    }
    setBusy('from-segments')
    try {
      const res = await subtitlesFromSegments(pid, ep)
      let applied = res
      try {
        applied = await getSubtitles(pid, ep)
      } catch {
        /* 读取失败时退回生成接口返回的 doc */
      }
      applySubs(applied, null)
      setSelectedCueId(null)
      toast('已从段表生成字幕', { tone: 'success', detail: `${applied.doc.cues.length} 条（未改写台词）` })
    } catch (e) {
      const err = toErr(e)
      toast('从段表生成失败', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setBusy(null)
    }
  }

  const onImportSrt = async () => {
    if (!pid || demo || importBusy) return
    if (subsSavingRef.current) {
      setImportError(new ApiError('E_BUSY', '正在保存字幕，请稍后再导入'))
      return
    }
    const text = importText.trim()
    if (!text) {
      setImportError(new ApiError('E_VALIDATION', '请粘贴 SRT 文本或选择 .srt 文件'))
      return
    }
    if (subsDocRef.current && subsDocRef.current.cues.length > 0) {
      const dirtyNote = subsDirty ? '（当前未保存的修改将丢失）' : ''
      if (!window.confirm(`导入 SRT 会替换当前字幕${dirtyNote}，是否继续？`)) return
    }
    setImportBusy(true)
    setImportError(null)
    try {
      const res = await importSrtText(pid, ep, text)
      let applied = res
      try {
        applied = await getSubtitles(pid, ep)
      } catch {
        /* 读取失败时退回导入接口返回的 doc */
      }
      applySubs(applied, null)
      setSelectedCueId(null)
      setImportOpen(false)
      setImportText('')
      toast('已导入 SRT', { tone: 'success', detail: `${applied.doc.cues.length} 条` })
    } catch (e) {
      setImportError(toErr(e))
    } finally {
      setImportBusy(false)
    }
  }

  const onPickSrtFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setImportError(null)
    void file
      .text()
      .then((text) => setImportText(text))
      .catch((err) => setImportError(toErr(err)))
  }

  const onExportSrt = async () => {
    const cur = subsDocRef.current
    if (!pid || demo || !cur || busy) return
    if (subsSavingRef.current) {
      toast('正在保存字幕，请稍后再导出', { tone: 'warn' })
      return
    }
    setBusy('export')
    let srt = ''
    let source: 'server' | 'local' = 'server'
    let reason: string | undefined
    try {
      let savedOk = true
      if (subsDirty) {
        if (subsConflict || subsValidation.errors.length > 0) savedOk = false
        else savedOk = await saveSubsNow()
      }
      if (savedOk) {
        try {
          const res = await exportSubtitlesSrt(pid, ep)
          srt = res.srt
        } catch (e) {
          reason = errorText(e)
        }
      } else {
        reason = subsConflict ? '存在保存冲突，使用当前本地内容' : '字幕校验未通过，使用当前本地内容'
      }
      if (!srt) {
        srt = buildSrt(subsDocRef.current?.cues ?? cur.cues)
        source = 'local'
      }
    } finally {
      setBusy(null)
    }
    if (!srt) {
      toast('没有可导出的字幕', { tone: 'warn' })
      return
    }
    downloadText(`ep${ep}.srt`, srt)
    if (source === 'server') toast('已导出 SRT', { tone: 'success' })
    else toast('已本地生成 SRT', { tone: 'warn', detail: reason })
  }

  /* ---------------------------------------------------------- 保存：卡片 */
  const saveCardsNow = useCallback(
    async (force = false): Promise<boolean> => {
      const cur = cardsDocRef.current
      if (!cur || !pid || demo) return false
      if (cardsSavingRef.current) return false
      const validation = validateCardDoc(cur)
      if (validation.errors.length > 0) {
        toast('悬浮卡片校验未通过', { tone: 'warn', detail: '修正红色错误后再保存' })
        return false
      }
      cardsSavingRef.current = true
      setCardsSaving(true)
      setCardsSaveError(null)
      const key = `${pid}:${ep}`
      try {
        const res = await saveCards(pid, ep, cur, force ? undefined : cardsVersionRef.current)
        if (scopeRef.current !== key) return true
        if (res.version > 0) {
          cardsVersionRef.current = res.version
          setCardsVersion(res.version)
        }
        setCardsConflict(null)
        setCardsSavedAt(Date.now())
        if (cardsDocRef.current === cur) {
          cardsDocRef.current = res.doc
          setCardsDoc(res.doc)
          setCardsDirty(false)
        }
        return true
      } catch (e) {
        if (scopeRef.current !== key) return false
        const err = toErr(e)
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          setCardsConflict(err)
          toast('悬浮卡片保存冲突', { tone: 'warn', detail: '文档已被其他操作修改：可载入最新或覆盖保存' })
        } else {
          setCardsSaveError(err)
          toast('悬浮卡片保存失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
        }
        return false
      } finally {
        if (scopeRef.current === key) {
          cardsSavingRef.current = false
          setCardsSaving(false)
        }
      }
    },
    [pid, ep, demo, toast],
  )

  useEffect(() => {
    if (!cardsDoc || !cardsDirty || cardsSaving || cardsConflict || cardsSaveError || cardsValidation.errors.length > 0) return
    const timer = window.setTimeout(() => {
      void saveCardsNow()
    }, 1400)
    return () => window.clearTimeout(timer)
  }, [cardsDoc, cardsDirty, cardsSaving, cardsConflict, cardsSaveError, cardsValidation.errors.length, saveCardsNow])

  const mutateCards = useCallback((fn: (doc: CardsDoc) => CardsDoc) => {
    if (batchBusyRef.current) return
    const cur = cardsDocRef.current
    if (!cur) return
    const next = fn(cur)
    cardsDocRef.current = next
    setCardsDoc(next)
    setCardsDirty(true)
    setCardsSaveError(null)
  }, [])

  const patchCard = (id: string, patch: Partial<SubtitleCard>) => {
    mutateCards((doc) => ({ ...doc, cards: doc.cards.map((c) => (c.id === id ? { ...c, ...patch } : c)) }))
  }

  const patchCardStyle = (id: string, patch: Partial<CardStyle>) => {
    mutateCards((doc) => ({
      ...doc,
      cards: doc.cards.map((c) => (c.id === id ? { ...c, style: { ...c.style, ...patch } } : c)),
    }))
  }

  const addCard = () => {
    const start = round3(Math.max(0, time))
    const card: SubtitleCard = {
      id: newCardId(),
      kind: 'text',
      title: '悬浮卡片',
      text: '新卡片文字\n第二行',
      start,
      end: round3(start + 3),
      anchor: { x: 60, y: 120 },
      size: [360, 140],
      style: { ...DEFAULT_CARD_STYLE },
      fade: { ...DEFAULT_CARD_FADE },
      visible: true,
    }
    mutateCards((doc) => ({ ...doc, cards: [...doc.cards, card] }))
    setSelectedCardId(card.id)
    toast('已添加悬浮卡片', { tone: 'info', detail: `从 ${start.toFixed(2)}s 开始` })
  }

  const deleteCard = (card: SubtitleCard) => {
    if (card.text.trim() && !window.confirm(`删除卡片「${card.title || card.text.replace(/\s+/g, ' ').slice(0, 20)}」？`)) return
    mutateCards((doc) => ({ ...doc, cards: doc.cards.filter((c) => c.id !== card.id) }))
    setSelectedCardId((prev) => (prev === card.id ? null : prev))
  }

  const setCanvasField = (index: 0 | 1, value: number) => {
    mutateCards((doc) => {
      const canvas: [number, number] = [doc.canvas[0], doc.canvas[1]]
      canvas[index] = value
      return { ...doc, canvas }
    })
  }

  const setPad = (value: number) => {
    mutateCards((doc) => ({ ...doc, pad: value }))
  }

  /* ---------------------------------------------------------- 批量操作（ops 原子提交） */

  /** 等自动保存落地（最多 ~3s），避免批量 ops 撞上在途保存。 */
  const waitForSaveIdle = async (busyRef: { current: boolean }): Promise<boolean> => {
    for (let i = 0; i < 30 && busyRef.current; i += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 100))
    }
    return !busyRef.current
  }

  const runSubsOps = useCallback(
    async (ops: SubtitleOp[], busyKey: string): Promise<SubtitlesResp | null> => {
      if (!pid || demo || !subsDocRef.current || batchBusyRef.current) return null
      if (busy) {
        toast('有导入 / 导出 / 生成操作进行中，请稍后再批量操作', { tone: 'warn' })
        return null
      }
      if (!(await waitForSaveIdle(subsSavingRef))) {
        toast('字幕正在保存，请稍后再试', { tone: 'warn' })
        return null
      }
      if (batchBusyRef.current) return null
      if (subsConflict) {
        toast('存在保存冲突，请先处理', { tone: 'warn', detail: '载入最新或覆盖保存后再批量操作' })
        return null
      }
      if (subsValidation.errors.length > 0) {
        toast('字幕校验未通过', { tone: 'warn', detail: '请先修正校验错误，再批量操作' })
        return null
      }
      batchBusyRef.current = true
      setBatchBusy(busyKey)
      const key = `${pid}:${ep}`
      try {
        // 有未保存修改时先保存，保证服务端 ops 作用在最新内容上（不丢本地编辑）。
        if (subsDirty) {
          const saved = await saveSubsNow()
          if (!saved) {
            toast('保存未完成，已取消批量操作', { tone: 'danger', detail: '请先处理保存失败/冲突' })
            return null
          }
        }
        const res = await subtitlesOps(pid, ep, ops, subsVersionRef.current)
        if (scopeRef.current !== key) return null
        applySubs(res, Date.now())
        return res
      } catch (e) {
        if (scopeRef.current !== key) return null
        const err = toErr(e)
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          setSubsConflict(err)
          toast('字幕保存冲突', { tone: 'warn', detail: '文档已被其他操作修改：可载入最新或覆盖保存' })
        } else {
          toast('字幕批量操作失败', { tone: 'danger', detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}` })
        }
        return null
      } finally {
        // 切项目/集后旧请求不得清掉新页面的批量锁（scope 切换时已重置）。
        if (scopeRef.current === key) {
          batchBusyRef.current = false
          setBatchBusy(null)
        }
      }
    },
    [pid, ep, demo, busy, subsDirty, subsConflict, subsValidation.errors.length, saveSubsNow, applySubs, toast],
  )

  const runCardsOps = useCallback(
    async (ops: CardOp[], busyKey: string): Promise<(CardsResp & { created_ids?: string[] }) | null> => {
      if (!pid || demo || !cardsDocRef.current || batchBusyRef.current) return null
      if (busy) {
        toast('有导入 / 导出 / 生成操作进行中，请稍后再批量操作', { tone: 'warn' })
        return null
      }
      if (!(await waitForSaveIdle(cardsSavingRef))) {
        toast('悬浮卡片正在保存，请稍后再试', { tone: 'warn' })
        return null
      }
      if (batchBusyRef.current) return null
      if (cardsConflict) {
        toast('存在保存冲突，请先处理', { tone: 'warn', detail: '载入最新或覆盖保存后再批量操作' })
        return null
      }
      if (cardsValidation.errors.length > 0) {
        toast('悬浮卡片校验未通过', { tone: 'warn', detail: '请先修正校验错误，再批量操作' })
        return null
      }
      batchBusyRef.current = true
      setBatchBusy(busyKey)
      const key = `${pid}:${ep}`
      try {
        if (cardsDirty) {
          const saved = await saveCardsNow()
          if (!saved) {
            toast('保存未完成，已取消批量操作', { tone: 'danger', detail: '请先处理保存失败/冲突' })
            return null
          }
        }
        const res = await cardsOps(pid, ep, ops, cardsVersionRef.current)
        if (scopeRef.current !== key) return null
        applyCards(res, Date.now())
        return res
      } catch (e) {
        if (scopeRef.current !== key) return null
        const err = toErr(e)
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          setCardsConflict(err)
          toast('悬浮卡片保存冲突', { tone: 'warn', detail: '文档已被其他操作修改：可载入最新或覆盖保存' })
        } else {
          toast('悬浮卡片批量操作失败', { tone: 'danger', detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}` })
        }
        return null
      } finally {
        if (scopeRef.current === key) {
          batchBusyRef.current = false
          setBatchBusy(null)
        }
      }
    },
    [pid, ep, demo, busy, cardsDirty, cardsConflict, cardsValidation.errors.length, saveCardsNow, applyCards, toast],
  )

  const batchDeleteCues = async () => {
    if (batchBusyRef.current || !cueSelectedIds.length) return
    const ordered = sortCues((subsDocRef.current?.cues ?? []).filter((c) => cueSelected.has(c.id)))
    if (!window.confirm(`删除选中的 ${ordered.length} 条字幕？`)) return
    const res = await runSubsOps(ordered.map((c) => ({ op: 'delete_cue' as const, id: c.id })), 'cues-delete')
    if (res) {
      clearCueSelection()
      toast(`已删除 ${ordered.length} 条字幕`, { tone: 'success' })
    }
  }

  const batchMergeCues = async () => {
    if (batchBusyRef.current || cueSelectedIds.length < 2) return
    const ordered = sortCues(subsDocRef.current?.cues ?? [])
    const runs = consecutiveSelectedRuns(ordered, cueSelected).filter((run) => run.length >= 2)
    const mergedCount = runs.reduce((sum, run) => sum + run.length, 0)
    const skipped = cueSelectedIds.length - mergedCount
    if (!runs.length) {
      toast('没有可合并的连续字幕', { tone: 'warn', detail: '请连续选中至少两条字幕；不连续的选中项会被跳过' })
      return
    }
    if (
      !window.confirm(
        `合并 ${runs.length} 组连续字幕（共 ${mergedCount} 条）？\n合并后文本按换行拼接，时间取每组首尾；${skipped ? `${skipped} 条不连续选中项将跳过。` : '不连续选中项会跳过。'}`,
      )
    ) {
      return
    }
    const ops: SubtitleOp[] = []
    for (const run of runs) {
      ops.push({ op: 'merge_cues', ids: run.map((c) => c.id) })
      // 与单条「与下一条合并」保持一致：文本用换行拼接，说话人取首个非空值。
      const text = run.map((c) => c.text).join('\n')
      const speaker = run.map((c) => c.speaker).find((s) => s.trim()) ?? ''
      ops.push({ op: 'update_cue', id: run[0].id, patch: { text, speaker } })
    }
    const res = await runSubsOps(ops, 'cues-merge')
    if (res) {
      setCueSelected(new Set(runs.map((run) => run[0].id)))
      setSelectedCueId(runs[0][0].id)
      toast(`已合并 ${runs.length} 组字幕`, {
        tone: 'success',
        detail: skipped ? `${skipped} 条不连续字幕未合并` : `共合并 ${mergedCount} 条`,
      })
    }
  }

  const batchShiftCues = async (delta: number) => {
    if (batchBusyRef.current || !cueSelectedIds.length) return
    const picked = (subsDocRef.current?.cues ?? []).filter((c) => cueSelected.has(c.id))
    if (!picked.length) return
    const minStart = Math.min(...picked.map((c) => c.start))
    const effective = delta < 0 ? Math.max(delta, -minStart) : delta
    if (!Number.isFinite(effective) || effective === 0) {
      toast('已到 0 秒，无法继续提前', { tone: 'warn' })
      return
    }
    const ops: SubtitleOp[] = picked.map((c) => ({
      op: 'update_cue',
      id: c.id,
      patch: { start: round3(c.start + effective), end: round3(c.end + effective) },
    }))
    const res = await runSubsOps(ops, delta < 0 ? 'cues-earlier' : 'cues-later')
    if (res) {
      toast(delta < 0 ? `已提前 ${Math.abs(effective).toFixed(2)}s` : `已延后 ${effective.toFixed(2)}s`, {
        tone: 'success',
        detail: `${picked.length} 条字幕`,
      })
    }
  }

  const batchDeleteCards = async () => {
    if (batchBusyRef.current || !cardSelectedIds.length) return
    const picked = (cardsDocRef.current?.cards ?? []).filter((c) => cardSelected.has(c.id))
    if (!window.confirm(`删除选中的 ${picked.length} 张悬浮卡片？`)) return
    const res = await runCardsOps(picked.map((c) => ({ op: 'delete_card' as const, id: c.id })), 'cards-delete')
    if (res) {
      clearCardSelection()
      toast(`已删除 ${picked.length} 张卡片`, { tone: 'success' })
    }
  }

  const batchSetCardsVisible = async (visible: boolean) => {
    if (batchBusyRef.current || !cardSelectedIds.length) return
    const picked = (cardsDocRef.current?.cards ?? []).filter((c) => cardSelected.has(c.id))
    if (!picked.length) return
    const ops: CardOp[] = picked.map((c) => ({ op: 'update_card', id: c.id, patch: { visible } }))
    const res = await runCardsOps(ops, visible ? 'cards-show' : 'cards-hide')
    if (res) {
      toast(visible ? `已显示 ${picked.length} 张卡片` : `已隐藏 ${picked.length} 张卡片`, { tone: 'success' })
    }
  }

  const batchDuplicateCards = async () => {
    if (batchBusyRef.current || !cardSelectedIds.length) return
    const picked = (cardsDocRef.current?.cards ?? []).filter((c) => cardSelected.has(c.id))
    if (!picked.length) return
    const ops: CardOp[] = picked.map((c) => ({
      op: 'add_card',
      kind: c.kind,
      title: `${c.title || '卡片'} 副本`,
      text: c.text,
      start: c.start,
      end: c.end,
      anchor: { x: c.anchor.x + 20, y: c.anchor.y + 20 },
      size: [c.size[0], c.size[1]],
      style: { ...c.style },
      fade: { ...c.fade },
      visible: c.visible,
    }))
    const res = await runCardsOps(ops, 'cards-copy')
    if (res) {
      const created = res.created_ids ?? []
      if (created.length) setCardSelected(new Set(created))
      else clearCardSelection()
      toast(`已复制 ${picked.length} 张卡片`, {
        tone: 'success',
        detail: created.length ? '副本已偏移 20px 并自动选中' : undefined,
      })
    }
  }

  /* ---------------------------------------------------------- 预览叠加 */
  const renderOverlay = useCallback(
    (t: number, size: { width: number; height: number }) => {
      if (tab === 'subtitles') {
        if (!subsDoc) return null
        return <SubtitleOverlay cues={subsDoc.cues} style={subsDoc.style} time={t} size={size} />
      }
      if (!cardsDoc) return null
      return <CardOverlay cards={cardsDoc.cards} canvas={cardsDoc.canvas} time={t} size={size} />
    },
    [tab, subsDoc, cardsDoc],
  )

  const changeTab = (key: string) => {
    const next: TabKey = key === 'cards' ? 'cards' : 'subtitles'
    setTab(next)
    if (!pid) return
    navigate(
      buildHash(`/p/${pid}/subtitles`, {
        ep: ep === 1 ? undefined : ep,
        tab: next === 'cards' ? 'cards' : undefined,
      }),
      { replace: true },
    )
  }

  /* ---------------------------------------------------------- 渲染片段 */
  const renderSubtitlesMain = (): JSX.Element => {
    if (subsLoading && !subsDoc) {
      return (
        <div className="card subs-loading">
          <SkeletonTable rows={4} />
        </div>
      )
    }
    if (subsError && !subsDoc) {
      return (
        <div className="subs-main-error">
          <ErrorCard
            error={subsError}
            title={isMissingEndpoint(subsError) ? '字幕接口尚未就绪' : '读取字幕失败'}
            onRetry={() => void loadSubtitles()}
          />
          {isMissingEndpoint(subsError) ? (
            <InlineNote tone="warn">
              后端字幕接口不可用（404/405）。请确认后端版本并重试；本页不会伪造字幕数据。
            </InlineNote>
          ) : null}
        </div>
      )
    }
    if (!subsDoc) {
      return (
        <EmptyState
          icon="fileText"
          title="没有字幕文档"
          description="接口返回为空。"
          action={
            <Button icon="refresh" onClick={() => void loadSubtitles()}>
              重新读取
            </Button>
          }
        />
      )
    }

    const cues = subsDoc.cues
    return (
      <>
        {subsError ? (
          <InlineNote tone="danger" className="subs-notice">
            <div>
              重新读取失败（{subsError.code}）：{subsError.message}。当前显示的是上次读取的内容，可继续编辑后重试保存。
            </div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadSubtitles()}>
                重试读取
              </Button>
            </div>
          </InlineNote>
        ) : null}
        <div className="subs-toolbar card">
          <div className="subs-toolbar__left">
            <Button size="sm" variant="primary" icon="plus" onClick={addCue}>
              添加字幕
            </Button>
            <Button size="sm" icon="sparkles" onClick={() => void onFromSegments()} loading={busy === 'from-segments'} disabled={!!busy}>
              从段表生成
            </Button>
            <Button
              size="sm"
              icon="upload"
              onClick={() => {
                setImportError(null)
                setImportOpen(true)
              }}
              disabled={!!busy}
            >
              导入 SRT
            </Button>
            <Button size="sm" icon="download" onClick={() => void onExportSrt()} loading={busy === 'export'} disabled={!!busy}>
              导出 SRT
            </Button>
          </div>
          <div className="subs-toolbar__right">
            {subsVersion > 0 ? (
              <Badge tone="neutral" size="sm" title="字幕文档版本（保存/批量操作基于 base_version）">
                v{subsVersion}
              </Badge>
            ) : null}
            <SaveStatus
              saving={subsSaving}
              dirty={subsDirty}
              conflict={subsConflict}
              error={subsSaveError}
              savedAt={subsSavedAt}
              errorCount={subsValidation.errors.length}
            />
            <Button
              size="sm"
              variant="secondary"
              icon="save"
              onClick={() => void saveSubsNow()}
              loading={subsSaving}
              disabled={!subsDirty || subsValidation.errors.length > 0 || !!subsConflict}
            >
              保存
            </Button>
          </div>
        </div>

        {subsConflict ? (
          <InlineNote tone="danger" className="subs-notice">
            <div className="subs-notice__title">
              保存冲突（{subsConflict.code}）：{subsConflict.message}
            </div>
            <div>服务端文档已被其他操作（例如 AI 助手）修改。请选择载入最新版本，或用当前编辑覆盖。</div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadSubtitles()}>
                载入最新
              </Button>
              <Button size="sm" variant="danger" icon="save" onClick={() => void saveSubsNow(true)} loading={subsSaving}>
                用我的版本覆盖
              </Button>
            </div>
          </InlineNote>
        ) : null}

        {subsSaveError ? (
          <InlineNote tone="danger" className="subs-notice">
            <div>
              保存失败（{subsSaveError.code}）：{subsSaveError.message}
            </div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void saveSubsNow()}>
                重试保存
              </Button>
            </div>
          </InlineNote>
        ) : null}

        <ValidationNotice result={subsValidation} kind="字幕" />

        <SubTimeline
          duration={timelineDuration}
          time={time}
          blocks={cueBlocks}
          onSeek={setTime}
          onSelect={setSelectedCueId}
          emptyLabel="还没有字幕，添加一条或用段表生成"
        />

        {cues.length === 0 ? (
          <div className="card subs-empty">
            <EmptyState
              icon="fileText"
              title="本集还没有字幕"
              description="可以从项目段表台词生成（不改写台词），或粘贴/选择 SRT 文件导入。"
              action={
                <Button variant="primary" icon="sparkles" onClick={() => void onFromSegments()} loading={busy === 'from-segments'}>
                  从段表生成
                </Button>
              }
              secondary={
                <Button
                  icon="upload"
                  onClick={() => {
                    setImportError(null)
                    setImportOpen(true)
                  }}
                >
                  导入 SRT
                </Button>
              }
            />
          </div>
        ) : (
          <div className="card subs-table-card">
            <div className="subs-table-head">
              <h2>
                <Icon name="list" size={15} /> 字幕条目
                <span className="subs-muted">{cues.length} 条</span>
              </h2>
              <div className="subs-table-actions">
                <div className="subs-shift">
                  <span>整体平移</span>
                  <NumberInput value={shift} onChange={setShift} step={0.1} min={0.01} suffix="s" className="subs-shift__num" aria-label="平移秒数" />
                  <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => shiftAll(-shift)} disabled={!cues.length}>
                    提前
                  </Button>
                  <Button size="sm" variant="ghost" icon="arrowRight" onClick={() => shiftAll(shift)} disabled={!cues.length}>
                    延后
                  </Button>
                </div>
                <Button size="sm" variant="ghost" icon="list" onClick={sortCuesNow} disabled={cues.length < 2}>
                  按开始时间排序
                </Button>
              </div>
            </div>
            {cueSelectedIds.length > 0 ? (
              <div style={{ padding: '8px 12px 0' }}>
                <BatchBar
                  count={cueSelectedIds.length}
                  total={cues.length}
                  label="条字幕"
                  names={
                    sortCues(cues.filter((c) => cueSelected.has(c.id)))
                      .slice(0, 6)
                      .map(cuePreview)
                      .join('、') + (cueSelectedIds.length > 6 ? ` 等 ${cueSelectedIds.length} 条` : '')
                  }
                  actions={[
                    {
                      key: 'delete',
                      label: '批量删除',
                      icon: 'trash',
                      variant: 'danger',
                      onClick: batchDeleteCues,
                      loading: batchBusy === 'cues-delete',
                      disabled: batchBusy !== null,
                    },
                    {
                      key: 'merge',
                      label: '合并连续',
                      icon: 'layers',
                      onClick: batchMergeCues,
                      loading: batchBusy === 'cues-merge',
                      disabled: batchBusy !== null || cueSelectedIds.length < 2,
                      title: '把连续选中的多条字幕合并成一条（不连续项跳过）',
                    },
                    {
                      key: 'earlier',
                      label: `提前 ${shift}s`,
                      icon: 'arrowLeft',
                      onClick: () => void batchShiftCues(-shift),
                      loading: batchBusy === 'cues-earlier',
                      disabled: batchBusy !== null,
                      title: `把选中字幕整体提前 ${shift}s（最早到 0s）`,
                    },
                    {
                      key: 'later',
                      label: `延后 ${shift}s`,
                      icon: 'arrowRight',
                      onClick: () => void batchShiftCues(shift),
                      loading: batchBusy === 'cues-later',
                      disabled: batchBusy !== null,
                      title: `把选中字幕整体延后 ${shift}s`,
                    },
                  ]}
                  onClear={clearCueSelection}
                  onSelectAll={selectAllCues}
                  allSelected={allCuesSelected}
                  someSelected={someCuesSelected}
                  sticky={false}
                  hint="批量删除 / 合并 / 偏移通过字幕 ops 接口原子提交；有未保存修改时会先自动保存，冲突或校验错误时不会提交。"
                />
              </div>
            ) : null}
            <div className="subs-table-scroll">
              <table className="subs-table">
                <thead>
                  <tr>
                    <th style={{ width: 36 }}>
                      <Checkbox
                        checked={allCuesSelected}
                        indeterminate={someCuesSelected && !allCuesSelected}
                        onChange={(checked) => (checked ? selectAllCues() : clearCueSelection())}
                        ariaLabel="全选字幕条目"
                      />
                    </th>
                    <th>#</th>
                    <th>开始 (s)</th>
                    <th>结束 (s)</th>
                    <th>文本</th>
                    <th>说话人</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {cues.map((c, i) => {
                    const active = time >= c.start && time < c.end
                    return (
                      <tr
                        key={c.id}
                        className={cls(
                          'subs-row',
                          selectedCueId === c.id && 'is-selected',
                          subsErrorIds.has(c.id) && 'is-invalid',
                          active && 'is-active',
                        )}
                        onClick={() => setSelectedCueId(c.id)}
                      >
                        <td className="subs-table__pick" onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={cueSelected.has(c.id)}
                            onChange={(checked) => toggleCue(c.id, checked)}
                            ariaLabel={`选择第 ${i + 1} 条字幕`}
                          />
                        </td>
                        <td className="subs-table__idx">
                          <button
                            type="button"
                            className="subs-idx-btn"
                            title="定位到该条字幕"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedCueId(c.id)
                              setTime(Math.max(0, c.start))
                            }}
                          >
                            {i + 1}
                          </button>
                        </td>
                        <td>
                          <NumberInput
                            value={c.start}
                            min={0}
                            step={0.01}
                            onChange={(v) => updateCue(c.id, { start: v })}
                            aria-label={`第 ${i + 1} 条开始时间`}
                          />
                        </td>
                        <td>
                          <NumberInput
                            value={c.end}
                            min={0}
                            step={0.01}
                            onChange={(v) => updateCue(c.id, { end: v })}
                            aria-label={`第 ${i + 1} 条结束时间`}
                          />
                        </td>
                        <td>
                          <Textarea
                            value={c.text}
                            rows={2}
                            onChange={(e) => updateCue(c.id, { text: e.target.value })}
                            placeholder="字幕文本（可多行）"
                            aria-label={`第 ${i + 1} 条文本`}
                          />
                        </td>
                        <td>
                          <TextInput
                            value={c.speaker}
                            onChange={(e) => updateCue(c.id, { speaker: e.target.value })}
                            placeholder="说话人"
                            aria-label={`第 ${i + 1} 条说话人`}
                          />
                        </td>
                        <td className="subs-table__ops">
                          <IconButton
                            icon="play"
                            label="从该条开始预览"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedCueId(c.id)
                              setTime(Math.max(0, c.start))
                            }}
                          />
                          <IconButton
                            icon="scissors"
                            label="在播放头/中点分割"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedCueId(c.id)
                              splitCue(c)
                            }}
                          />
                          <IconButton
                            icon="layers"
                            label="与下一条合并"
                            size="sm"
                            disabled={!hasNextCue(c)}
                            onClick={(e) => {
                              e.stopPropagation()
                              mergeCue(c)
                            }}
                          />
                          <IconButton
                            icon="trash"
                            label="删除该条"
                            size="sm"
                            variant="danger"
                            onClick={(e) => {
                              e.stopPropagation()
                              deleteCue(c.id)
                            }}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </>
    )
  }

  const renderCardsMain = (): JSX.Element => {
    if (cardsLoading && !cardsDoc) {
      return (
        <div className="card subs-loading">
          <SkeletonTable rows={4} />
        </div>
      )
    }
    if (cardsError && !cardsDoc) {
      return (
        <div className="subs-main-error">
          <ErrorCard
            error={cardsError}
            title={isMissingEndpoint(cardsError) ? '悬浮卡片接口尚未就绪' : '读取悬浮卡片失败'}
            onRetry={() => void loadCards()}
          />
          {isMissingEndpoint(cardsError) ? (
            <InlineNote tone="warn">
              后端悬浮卡片接口不可用（404/405）。请确认后端版本并重试；本页不会伪造卡片数据。
            </InlineNote>
          ) : null}
        </div>
      )
    }
    if (!cardsDoc) {
      return (
        <EmptyState
          icon="layers"
          title="没有悬浮卡片文档"
          description="接口返回为空。"
          action={
            <Button icon="refresh" onClick={() => void loadCards()}>
              重新读取
            </Button>
          }
        />
      )
    }

    const cards = cardsDoc.cards
    return (
      <>
        {cardsError ? (
          <InlineNote tone="danger" className="subs-notice">
            <div>
              重新读取失败（{cardsError.code}）：{cardsError.message}。当前显示的是上次读取的内容，可继续编辑后重试保存。
            </div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadCards()}>
                重试读取
              </Button>
            </div>
          </InlineNote>
        ) : null}
        <div className="subs-toolbar card">
          <div className="subs-toolbar__left">
            <Button size="sm" variant="primary" icon="plus" onClick={addCard}>
              添加卡片
            </Button>
            <span className="subs-muted">
              画布 {cardsDoc.canvas[0]}×{cardsDoc.canvas[1]} · pad {cardsDoc.pad} · {cards.length} 张
            </span>
            {cards.length > 0 ? (
              <Checkbox
                checked={allCardsSelected}
                indeterminate={someCardsSelected && !allCardsSelected}
                onChange={(checked) => (checked ? selectAllCards() : clearCardSelection())}
                label={`全选（${cards.length}）`}
                ariaLabel="全选悬浮卡片"
              />
            ) : null}
          </div>
          <div className="subs-toolbar__right">
            {cardsVersion > 0 ? (
              <Badge tone="neutral" size="sm" title="悬浮卡片文档版本（保存/批量操作基于 base_version）">
                v{cardsVersion}
              </Badge>
            ) : null}
            <SaveStatus
              saving={cardsSaving}
              dirty={cardsDirty}
              conflict={cardsConflict}
              error={cardsSaveError}
              savedAt={cardsSavedAt}
              errorCount={cardsValidation.errors.length}
            />
            <Button
              size="sm"
              variant="secondary"
              icon="save"
              onClick={() => void saveCardsNow()}
              loading={cardsSaving}
              disabled={!cardsDirty || cardsValidation.errors.length > 0 || !!cardsConflict}
            >
              保存
            </Button>
          </div>
        </div>

        {cardsConflict ? (
          <InlineNote tone="danger" className="subs-notice">
            <div className="subs-notice__title">
              保存冲突（{cardsConflict.code}）：{cardsConflict.message}
            </div>
            <div>服务端文档已被其他操作（例如 AI 助手）修改。请选择载入最新版本，或用当前编辑覆盖。</div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadCards()}>
                载入最新
              </Button>
              <Button size="sm" variant="danger" icon="save" onClick={() => void saveCardsNow(true)} loading={cardsSaving}>
                用我的版本覆盖
              </Button>
            </div>
          </InlineNote>
        ) : null}

        {cardsSaveError ? (
          <InlineNote tone="danger" className="subs-notice">
            <div>
              保存失败（{cardsSaveError.code}）：{cardsSaveError.message}
            </div>
            <div className="subs-conflict-actions">
              <Button size="sm" variant="secondary" icon="refresh" onClick={() => void saveCardsNow()}>
                重试保存
              </Button>
            </div>
          </InlineNote>
        ) : null}

        <ValidationNotice result={cardsValidation} kind="卡片" />

        <SubTimeline
          duration={timelineDuration}
          time={time}
          blocks={cardBlocks}
          onSeek={setTime}
          onSelect={setSelectedCardId}
          emptyLabel="还没有卡片，点击「添加卡片」"
        />

        {cardSelectedIds.length > 0 ? (
          <BatchBar
            count={cardSelectedIds.length}
            total={cards.length}
            label="张卡片"
            names={
              cards
                .filter((c) => cardSelected.has(c.id))
                .slice(0, 6)
                .map((c) => c.title || c.text.replace(/\s+/g, ' ').slice(0, 10) || '卡片')
                .join('、') + (cardSelectedIds.length > 6 ? ` 等 ${cardSelectedIds.length} 张` : '')
            }
            actions={[
              {
                key: 'delete',
                label: '批量删除',
                icon: 'trash',
                variant: 'danger',
                onClick: batchDeleteCards,
                loading: batchBusy === 'cards-delete',
                disabled: batchBusy !== null,
              },
              {
                key: 'show',
                label: '批量显示',
                icon: 'eye',
                onClick: () => void batchSetCardsVisible(true),
                loading: batchBusy === 'cards-show',
                disabled: batchBusy !== null,
                title: '把选中卡片设为在成片中显示',
              },
              {
                key: 'hide',
                label: '批量隐藏',
                icon: 'eye',
                onClick: () => void batchSetCardsVisible(false),
                loading: batchBusy === 'cards-hide',
                disabled: batchBusy !== null,
                title: '把选中卡片设为隐藏（不删除）',
              },
              {
                key: 'copy',
                label: '批量复制',
                icon: 'copy',
                onClick: batchDuplicateCards,
                loading: batchBusy === 'cards-copy',
                disabled: batchBusy !== null,
                title: '为每张选中卡片新建一份副本（锚点偏移 20px）',
              },
            ]}
            onClear={clearCardSelection}
            onSelectAll={selectAllCards}
            allSelected={allCardsSelected}
            someSelected={someCardsSelected}
            sticky={false}
            hint="显示/隐藏用 update_card、删除用 delete_card、复制用 add_card 批量原子提交；有未保存修改时会先自动保存。"
          />
        ) : null}

        {cards.length === 0 ? (
          <div className="card subs-empty">
            <EmptyState
              icon="layers"
              title="本集还没有悬浮卡片"
              description="卡片以画布坐标为基准，渲染时按 canvas→成片比例叠加；文本支持多行。"
              action={
                <Button variant="primary" icon="plus" onClick={addCard}>
                  添加卡片
                </Button>
              }
            />
          </div>
        ) : (
          <div className="subs-cards">
            {cards.map((c, i) => (
              <div
                key={c.id}
                className={cls(
                  'subs-card-row',
                  selectedCardId === c.id && 'is-selected',
                  cardsErrorIds.has(c.id) && 'is-invalid',
                )}
                onClick={() => setSelectedCardId(c.id)}
              >
                <span className="subs-card-row__pick" onClick={(e) => e.stopPropagation()}>
                  <Checkbox
                    checked={cardSelected.has(c.id)}
                    onChange={(checked) => toggleCard(c.id, checked)}
                    ariaLabel={`选择卡片 ${c.title || i + 1}`}
                  />
                </span>
                <div className="subs-card-row__main">
                  <div className="subs-card-row__title">
                    <Badge tone={kindTone(c.kind)} size="sm">
                      {kindLabel(c.kind)}
                    </Badge>
                    <strong>{c.title || `卡片 ${i + 1}`}</strong>
                    {!c.visible ? (
                      <Badge tone="neutral" size="sm">
                        隐藏
                      </Badge>
                    ) : null}
                  </div>
                  <div className="subs-card-row__text">{c.text || '（空文本）'}</div>
                  <div className="subs-card-row__meta">
                    <span>
                      {fmtPreviewTime(c.start)} – {fmtPreviewTime(c.end)}
                    </span>
                    <span>
                      位置 {c.anchor.x}, {c.anchor.y}
                    </span>
                    <span>
                      尺寸 {c.size[0]}×{c.size[1]}
                    </span>
                    <span>
                      淡入 {c.fade.in}s / 淡出 {c.fade.out}s
                    </span>
                  </div>
                </div>
                <div className="subs-card-row__ops">
                  <IconButton
                    icon="play"
                    label="从该卡片开始预览"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      setSelectedCardId(c.id)
                      setTime(Math.max(0, c.start))
                    }}
                  />
                  <IconButton
                    icon="eye"
                    label={c.visible ? '隐藏该卡片' : '显示该卡片'}
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      patchCard(c.id, { visible: !c.visible })
                    }}
                  />
                  <IconButton
                    icon="trash"
                    label="删除该卡片"
                    size="sm"
                    variant="danger"
                    onClick={(e) => {
                      e.stopPropagation()
                      deleteCard(c)
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </>
    )
  }

  const stylePanel = subsDoc ? (
    <div className="card subs-panel">
      <div className="subs-panel__head">
        <h2>
          <Icon name="sliders" size={15} /> 字幕样式
        </h2>
        <span className="subs-panel__hint-inline">预览按 1080 宽等比缩放</span>
      </div>
      <div className="subs-style-grid">
        <Field label="字体">
          <TextInput value={subsDoc.style.font} onChange={(e) => setStyle({ font: e.target.value })} />
        </Field>
        <Field label="字号">
          <NumberInput value={subsDoc.style.font_size} min={1} step={1} onChange={(v) => setStyle({ font_size: v })} />
        </Field>
        <ColorField label="颜色" value={subsDoc.style.color} onChange={(v) => setStyle({ color: v })} />
        <Field label="描边">
          <NumberInput value={subsDoc.style.outline} min={0} step={0.5} onChange={(v) => setStyle({ outline: v })} />
        </Field>
        <ColorField label="描边颜色" value={subsDoc.style.outline_color} onChange={(v) => setStyle({ outline_color: v })} />
        <Field label="位置">
          <Select options={POSITION_OPTIONS} value={subsDoc.style.position} onChange={(v) => setStyle({ position: v })} />
        </Field>
        <Field label="边距 margin_v">
          <NumberInput value={subsDoc.style.margin_v} min={0} step={1} suffix="px" onChange={(v) => setStyle({ margin_v: v })} />
        </Field>
        <Field label="对齐">
          <Select
            options={ALIGNMENT_OPTIONS}
            value={String(subsDoc.style.alignment)}
            onChange={(v) => setStyle({ alignment: Number(v) || 2 })}
          />
        </Field>
      </div>
      <div className="subs-panel__foot">
        <span className="subs-panel__hint-inline">样式修改自动保存；与 AI 助手共用同一份文档。</span>
        <Button
          size="sm"
          variant="secondary"
          icon="save"
          onClick={() => void saveSubsNow()}
          loading={subsSaving}
          disabled={!subsDirty || subsValidation.errors.length > 0 || !!subsConflict}
        >
          保存样式
        </Button>
      </div>
    </div>
  ) : null

  const cardsPanel = cardsDoc ? (
    <>
      <div className="card subs-panel">
        <div className="subs-panel__head">
          <h2>
            <Icon name="maximize" size={15} /> 画布设置
          </h2>
          <Badge tone="neutral" size="sm">
            canvas → 成片等比缩放
          </Badge>
        </div>
        <div className="subs-form-grid">
          <Field label="画布宽">
            <NumberInput value={cardsDoc.canvas[0]} min={1} step={1} onChange={(v) => setCanvasField(0, v)} />
          </Field>
          <Field label="画布高">
            <NumberInput value={cardsDoc.canvas[1]} min={1} step={1} onChange={(v) => setCanvasField(1, v)} />
          </Field>
          <Field label="安全边距 pad">
            <NumberInput value={cardsDoc.pad} min={0} step={1} onChange={setPad} />
          </Field>
        </div>
        <div className="subs-panel__hint">卡片 anchor/size 以该画布为基准；渲染时按 canvas→成片比例缩放，pad 为参考安全边距。</div>
      </div>

      {selectedCard ? (
        <div className="card subs-panel">
          <div className="subs-panel__head">
            <h2>
              <Icon name="layers" size={15} /> 卡片属性
            </h2>
            <Badge tone={kindTone(selectedCard.kind)} size="sm">
              {kindLabel(selectedCard.kind)}
            </Badge>
          </div>
          <div className="subs-form-grid">
            <Field label="类型">
              <Select options={KIND_OPTIONS} value={selectedCard.kind} onChange={(v) => patchCard(selectedCard.id, { kind: v })} />
            </Field>
            <Field label="标题">
              <TextInput
                value={selectedCard.title}
                onChange={(e) => patchCard(selectedCard.id, { title: e.target.value })}
                placeholder="卡片标题（仅列表显示）"
              />
            </Field>
            <Field label="文本（支持多行）" className="subs-field--full">
              <Textarea rows={3} value={selectedCard.text} onChange={(e) => patchCard(selectedCard.id, { text: e.target.value })} />
            </Field>
            <Field label="开始 (s)">
              <NumberInput value={selectedCard.start} step={0.01} min={0} onChange={(v) => patchCard(selectedCard.id, { start: v })} />
            </Field>
            <Field label="结束 (s)">
              <NumberInput value={selectedCard.end} step={0.01} min={0} onChange={(v) => patchCard(selectedCard.id, { end: v })} />
            </Field>
            <Field label="锚点 X">
              <NumberInput
                value={selectedCard.anchor.x}
                step={1}
                onChange={(v) => patchCard(selectedCard.id, { anchor: { ...selectedCard.anchor, x: v } })}
              />
            </Field>
            <Field label="锚点 Y">
              <NumberInput
                value={selectedCard.anchor.y}
                step={1}
                onChange={(v) => patchCard(selectedCard.id, { anchor: { ...selectedCard.anchor, y: v } })}
              />
            </Field>
            <Field label="宽">
              <NumberInput
                value={selectedCard.size[0]}
                step={1}
                min={1}
                onChange={(v) => patchCard(selectedCard.id, { size: [v, selectedCard.size[1]] })}
              />
            </Field>
            <Field label="高">
              <NumberInput
                value={selectedCard.size[1]}
                step={1}
                min={1}
                onChange={(v) => patchCard(selectedCard.id, { size: [selectedCard.size[0], v] })}
              />
            </Field>
            <Field label="淡入 (s)">
              <NumberInput
                value={selectedCard.fade.in}
                step={0.05}
                min={0}
                onChange={(v) => patchCard(selectedCard.id, { fade: { ...selectedCard.fade, in: v } })}
              />
            </Field>
            <Field label="淡出 (s)">
              <NumberInput
                value={selectedCard.fade.out}
                step={0.05}
                min={0}
                onChange={(v) => patchCard(selectedCard.id, { fade: { ...selectedCard.fade, out: v } })}
              />
            </Field>
            <Field label="字体">
              <TextInput
                value={selectedCard.style.font}
                onChange={(e) => patchCardStyle(selectedCard.id, { font: e.target.value })}
              />
            </Field>
            <Field label="字号">
              <NumberInput
                value={selectedCard.style.font_size}
                step={1}
                min={1}
                onChange={(v) => patchCardStyle(selectedCard.id, { font_size: v })}
              />
            </Field>
            <ColorField
              className="subs-field--full"
              label="文字颜色"
              value={selectedCard.style.color}
              onChange={(v) => patchCardStyle(selectedCard.id, { color: v })}
            />
            <Field label="背景" className="subs-field--full">
              <TextInput
                value={selectedCard.style.background}
                onChange={(e) => patchCardStyle(selectedCard.id, { background: e.target.value })}
                placeholder="rgba(0,0,0,0.55)"
              />
            </Field>
            <Field label="圆角">
              <NumberInput
                value={selectedCard.style.border_radius}
                step={1}
                min={0}
                onChange={(v) => patchCardStyle(selectedCard.id, { border_radius: v })}
              />
            </Field>
            <Field label="内边距">
              <NumberInput
                value={selectedCard.style.padding}
                step={1}
                min={0}
                onChange={(v) => patchCardStyle(selectedCard.id, { padding: v })}
              />
            </Field>
            <Field label="对齐">
              <Select
                options={ALIGN_OPTIONS}
                value={selectedCard.style.align}
                onChange={(v) => patchCardStyle(selectedCard.id, { align: v })}
              />
            </Field>
            <Field label="可见">
              <Checkbox
                checked={selectedCard.visible}
                onChange={(v) => patchCard(selectedCard.id, { visible: v })}
                label="在成片中显示"
              />
            </Field>
          </div>
        </div>
      ) : (
        <div className="card subs-panel subs-panel--empty">
          <Icon name="layers" size={16} />
          <span>在左侧列表选择一张卡片编辑属性</span>
        </div>
      )}
    </>
  ) : null

  const previewAspect = cardsDoc && cardsDoc.canvas[1] > 0 ? cardsDoc.canvas[0] / cardsDoc.canvas[1] : 9 / 16

  /* ---------------------------------------------------------- 页面渲染 */
  const head = (
    <div className="page-head">
      <div>
        <h1 className="page-title">
          字幕台
          <span className="page-title__badges">
            <Badge tone="violet" size="sm">
              第 {ep} 集
            </Badge>
            {project ? (
              <Badge tone="neutral" size="sm">
                {project.title}
              </Badge>
            ) : null}
            {queue?.worker?.current_job_id ? (
              <Badge tone="info" size="sm" dot>
                后台任务运行中
              </Badge>
            ) : null}
          </span>
        </h1>
        <div className="page-sub">
          字幕与悬浮卡片按集保存，自动保存（PUT base_version）；AI 助手通过 <code>mw_subtitles_*</code> / <code>mw_cards_*</code>{' '}
          操作同一份文档。
        </div>
      </div>
      <div className="page-head__actions">
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          loading={subsLoading || cardsLoading}
          onClick={() => {
            void loadSubtitles()
            void loadCards()
            void loadClips()
          }}
        >
          刷新
        </Button>
      </div>
    </div>
  )

  if (demo) {
    return (
      <div className="page subs-page">
        {head}
        <InlineNote tone="violet">演示项目没有真实后端文档；请打开真实项目使用字幕台与悬浮卡片。</InlineNote>
      </div>
    )
  }

  if (!pid) {
    return (
      <div className="page subs-page">
        {head}
        <InlineNote tone="danger">缺少项目 ID（路由应为 #/p/&lt;pid&gt;/subtitles）。</InlineNote>
      </div>
    )
  }

  return (
    <div className="page subs-page">
      {head}

      <div className="subs-tabs-row">
        <Tabs
          ariaLabel="字幕台视图"
          value={tab}
          onChange={changeTab}
          items={[
            { key: 'subtitles', label: '字幕', icon: 'list', count: subsDoc?.cues.length },
            { key: 'cards', label: '悬浮卡片', icon: 'layers', count: cardsDoc?.cards.length },
          ]}
        />
        <span className="subs-tabs-hint">预览与时间轴在两个字幕 tab 间共用</span>
      </div>

      <div className="subs-grid">
        <section className="subs-main">{tab === 'subtitles' ? renderSubtitlesMain() : renderCardsMain()}</section>
        <aside className="subs-side">
          <div className="subs-side__sticky">
            <PreviewStage
              sources={sources}
              time={time}
              playing={playing}
              onTimeChange={setTime}
              onPlayingChange={setPlaying}
              duration={timelineDuration}
              aspect={previewAspect}
              renderOverlay={renderOverlay}
            />
            {clipsError ? (
              <InlineNote tone="warn" className="subs-preview-note">
                片段视频读取失败（{clipsError.code}）：{clipsError.message}。预览将仅显示叠加层。
              </InlineNote>
            ) : null}
            {!clipsLoading && !clipsError && sources.length === 0 ? (
              <InlineNote tone="info" className="subs-preview-note">
                本集暂无可用片段视频，预览将仅显示叠加层；生成片段后点刷新。
              </InlineNote>
            ) : null}
            {tab === 'subtitles' ? stylePanel : cardsPanel}
          </div>
        </aside>
      </div>

      <Modal
        open={importOpen}
        onClose={() => {
          if (!importBusy) setImportOpen(false)
        }}
        title="导入 SRT"
        subtitle="解析后替换本集 cues；格式错误会返回 422。"
        icon="upload"
        size="md"
        dismissible={!importBusy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setImportOpen(false)} disabled={importBusy}>
              取消
            </Button>
            <Button variant="primary" icon="upload" onClick={() => void onImportSrt()} loading={importBusy}>
              导入并替换
            </Button>
          </>
        }
      >
        <div className="subs-import">
          <div className="subs-import__row">
            <input type="file" accept=".srt,text/plain" onChange={onPickSrtFile} aria-label="选择 SRT 文件" />
            <span className="subs-muted">或直接粘贴 SRT 内容</span>
          </div>
          <Textarea
            value={importText}
            rows={12}
            onChange={(e) => {
              setImportText(e.target.value)
              setImportError(null)
            }}
            placeholder={'1\n00:00:00,500 --> 00:00:02,800\n台词文本\n'}
            aria-label="SRT 文本"
          />
          {importError ? <ErrorCard compact error={importError} title="导入失败" /> : null}
          <div className="subs-panel__hint">导入会替换当前全部 cues；如当前有未保存修改，将丢失。</div>
        </div>
      </Modal>
    </div>
  )
}
