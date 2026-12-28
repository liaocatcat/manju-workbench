import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ApiError, errorText, isApiError, isMissingEndpoint, mediaPath, mediaUrl } from '../api/client'
import { isDemoProjectId } from '../api/demoData'
import {
  editOps,
  getCardsDoc,
  getEdit,
  getEditSources,
  getSubtitlesDoc,
  renderEdit,
  saveEdit,
  type CardItem,
  type CardsDoc,
  type EditClip,
  type EditClipSource,
  type EditDoc,
  type EditOpsResp,
  type EditRenderFile,
  type EditRenderResp,
  type EditSource,
  type EditTrack,
  type SubtitleCue,
  type SubtitleDoc,
} from '../api/edit'
import { navigate, useRoute } from '../lib/router'
import { useApp } from '../state/AppContext'
import { useShellScope } from '../components/AppShell'
import { useBatchSelection } from '../lib/useBatchSelection'
import { BatchBar } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  IconButton,
  InlineNote,
  Spinner,
  type Tone,
} from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'
import { cls } from '../lib/format'
import '../styles/edit.css'

/* ------------------------------------------------------------------ 常量 */

const MIN_CLIP = 0.1
const SNAP_PX = 8
const SAVE_DEBOUNCE_MS = 900
const EMPTY_CLIPS: EditClip[] = []
const SOURCE_DRAG_TYPE = 'application/x-manju-edit-source'

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'

interface DragState {
  kind: 'move' | 'trim-left' | 'trim-right'
  clipId: string
  startX: number
  origClip: EditClip
  origDoc: EditDoc
}

interface VideoMeta {
  w: number
  h: number
}

/* ------------------------------------------------------------------ 工具 */

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function newClipId(): string {
  return `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

function emptyTrack(): EditTrack {
  return { id: 'v1', kind: 'video', name: '主视频', locked: false, hidden: false, clips: [] }
}

function firstVideoTrack(doc: EditDoc | null): EditTrack | null {
  if (!doc) return null
  return doc.tracks.find((t) => t.kind === 'video') ?? doc.tracks[0] ?? null
}

function replaceTrack(doc: EditDoc, trackId: string, next: EditTrack): EditDoc {
  return { ...doc, tracks: doc.tracks.map((t) => (t.id === trackId ? next : t)) }
}

function timelineEnd(clips: EditClip[]): number {
  let end = 0
  for (const c of clips) end = Math.max(end, c.start + c.duration)
  return end
}

function findClipAt(clips: EditClip[], t: number): EditClip | null {
  for (const c of clips) {
    if (t >= c.start - 1e-6 && t < c.start + c.duration - 1e-6) return c
  }
  return null
}

function compareSources(a: EditSource, b: EditSource): number {
  const code = String(a.segment_code ?? '').localeCompare(String(b.segment_code ?? ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  })
  if (code !== 0) return code
  const ver = num(a.version, 0) - num(b.version, 0)
  if (ver !== 0) return ver
  return String(a.id).localeCompare(String(b.id))
}

function normalizeClip(raw: unknown): EditClip | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Partial<EditClip> & Record<string, unknown>
  const sourceRaw = (c.source && typeof c.source === 'object' ? c.source : {}) as Partial<EditClipSource> &
    Record<string, unknown>
  const start = Math.max(0, num(c.start, 0))
  const inSec = Math.max(0, num(c.in, 0))
  const srcDur = num(sourceRaw.duration, 0)
  const duration = Math.max(0, num(c.duration, srcDur > inSec ? srcDur - inSec : 0))
  const id = typeof c.id === 'string' && c.id ? c.id : newClipId()
  const source: EditClipSource = {
    kind: typeof sourceRaw.kind === 'string' ? sourceRaw.kind : 'clip',
    duration: srcDur > 0 ? srcDur : duration,
    clip_id: typeof sourceRaw.clip_id === 'string' ? sourceRaw.clip_id : undefined,
    label: typeof sourceRaw.label === 'string' ? sourceRaw.label : undefined,
    path: typeof sourceRaw.path === 'string' ? sourceRaw.path : undefined,
  }
  return { ...(c as Record<string, unknown>), id, source, start, in: inSec, duration } as EditClip
}

function normalizeDoc(raw: unknown, ep: number): EditDoc {
  const base = raw && typeof raw === 'object' ? (raw as Partial<EditDoc> & Record<string, unknown>) : {}
  const rawTracks = Array.isArray(base.tracks) ? base.tracks : []
  let tracks: EditTrack[] = []
  for (const t of rawTracks) {
    if (!t || typeof t !== 'object') continue
    const tr = t as Partial<EditTrack> & Record<string, unknown>
    const clipsRaw = Array.isArray(tr.clips) ? tr.clips : []
    const clips = clipsRaw
      .map(normalizeClip)
      .filter((c): c is EditClip => c != null)
      .sort((a, b) => a.start - b.start)
    tracks.push({
      ...(tr as Record<string, unknown>),
      id: typeof tr.id === 'string' && tr.id ? tr.id : `v${tracks.length + 1}`,
      kind: typeof tr.kind === 'string' && tr.kind ? tr.kind : 'video',
      name: typeof tr.name === 'string' ? tr.name : undefined,
      locked: Boolean(tr.locked),
      hidden: Boolean(tr.hidden),
      clips,
    })
  }
  if (!tracks.some((t) => t.kind === 'video')) tracks = [emptyTrack(), ...tracks]
  if (!tracks.length) tracks = [emptyTrack()]
  const view = base.view && typeof base.view === 'object' ? base.view : undefined
  return {
    ...base,
    schema_version: num(base.schema_version, 1),
    ep: num(base.ep, ep),
    tracks,
    view: { zoom: clamp(num(view?.zoom, 80), 20, 240), scroll: Math.max(0, num(view?.scroll, 0)) },
  }
}

function normalizeSource(raw: unknown): EditSource | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<EditSource> & Record<string, unknown>
  const id = typeof s.id === 'string' && s.id ? s.id : ''
  if (!id) return null
  return {
    ...(s as Record<string, unknown>),
    id,
    segment_code: typeof s.segment_code === 'string' ? s.segment_code : undefined,
    segment_title: typeof s.segment_title === 'string' ? s.segment_title : undefined,
    version: num(s.version, 0),
    video_path: typeof s.video_path === 'string' ? s.video_path : undefined,
    rel_path: typeof s.rel_path === 'string' ? s.rel_path : undefined,
    url: typeof s.url === 'string' ? s.url : undefined,
    duration_sec: s.duration_sec == null ? null : num(s.duration_sec, 0),
    width: s.width == null ? null : num(s.width, 0),
    height: s.height == null ? null : num(s.height, 0),
    selected: Boolean(s.selected),
    exists: s.exists == null ? undefined : Boolean(s.exists),
  }
}

function normalizeSources(raw: unknown): EditSource[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: unknown[] }).items)
      : []
  return arr.map(normalizeSource).filter((s): s is EditSource => s != null)
}

function normalizeSubtitleDoc(raw: unknown): SubtitleDoc | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Partial<SubtitleDoc> & Record<string, unknown>
  const cuesRaw = Array.isArray(d.cues) ? d.cues : []
  const cues: SubtitleCue[] = []
  for (const c of cuesRaw) {
    if (!c || typeof c !== 'object') continue
    const cue = c as Partial<SubtitleCue> & Record<string, unknown>
    const start = num(cue.start, 0)
    const end = num(cue.end, 0)
    if (!(end > start)) continue
    cues.push({
      ...(cue as Record<string, unknown>),
      start,
      end,
      text: typeof cue.text === 'string' ? cue.text : '',
    } as SubtitleCue)
  }
  return { ...d, cues }
}

function normalizeCardsDoc(raw: unknown): CardsDoc | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Partial<CardsDoc> & Record<string, unknown>
  const cardsRaw = Array.isArray(d.cards) ? d.cards : []
  const cards: CardItem[] = []
  for (const c of cardsRaw) {
    if (!c || typeof c !== 'object') continue
    const card = c as Partial<CardItem> & Record<string, unknown>
    const start = num(card.start, 0)
    const end = num(card.end, 0)
    if (!(end > start)) continue
    cards.push({
      ...(card as Record<string, unknown>),
      id: typeof card.id === 'string' && card.id ? card.id : newClipId(),
      start,
      end,
    } as CardItem)
  }
  return { ...d, cards }
}

function makeClip(source: EditSource, start: number, duration: number): EditClip {
  const label =
    [source.segment_code, source.version != null ? `v${source.version}` : ''].filter(Boolean).join(' ') || source.id
  return {
    id: newClipId(),
    source: {
      kind: 'clip',
      clip_id: source.id,
      label,
      path: source.rel_path || source.video_path || '',
      duration,
    },
    start: round3(start),
    in: 0,
    duration: round3(duration),
  }
}

function snapStartValue(start: number, duration: number, points: number[], threshold: number): number {
  let best = start
  let bestDist = threshold + 1e-9
  for (const p of points) {
    const dStart = Math.abs(start - p)
    if (dStart < bestDist) {
      bestDist = dStart
      best = p
    }
    const dEnd = Math.abs(start + duration - p)
    if (dEnd < bestDist) {
      bestDist = dEnd
      best = p - duration
    }
  }
  return best
}

function snapPointValue(value: number, points: number[], threshold: number): number {
  let best = value
  let bestDist = threshold + 1e-9
  for (const p of points) {
    const d = Math.abs(value - p)
    if (d < bestDist) {
      bestDist = d
      best = p
    }
  }
  return best
}

function applyDrag(
  prev: EditDoc,
  drag: DragState,
  deltaSec: number,
  zoom: number,
  snapEnabled: boolean,
  playhead: number,
): EditDoc | null {
  const track = firstVideoTrack(prev)
  if (!track) return null
  const current = track.clips.find((c) => c.id === drag.clipId)
  if (!current) return null
  const orig = drag.origClip
  const others = track.clips.filter((c) => c.id !== orig.id)
  let prevBound = 0
  let nextBound = Infinity
  for (const c of others) {
    const end = c.start + c.duration
    if (end <= orig.start + 1e-6) prevBound = Math.max(prevBound, end)
    if (c.start >= orig.start + orig.duration - 1e-6) nextBound = Math.min(nextBound, c.start)
  }
  const threshold = SNAP_PX / Math.max(1, zoom)
  const points = [0, playhead, ...others.flatMap((c) => [c.start, c.start + c.duration])]
  let next: EditClip

  if (drag.kind === 'move') {
    let start = orig.start + deltaSec
    if (snapEnabled) start = snapStartValue(start, orig.duration, points, threshold)
    start = clamp(start, Math.max(0, prevBound), Math.max(Math.max(0, prevBound), nextBound - orig.duration))
    start = round3(start)
    if (Math.abs(start - current.start) < 1e-4) return null
    next = { ...current, start }
  } else if (drag.kind === 'trim-left') {
    const minDelta = Math.max(-orig.in, prevBound - orig.start, -orig.start)
    const maxDelta = orig.duration - MIN_CLIP
    if (maxDelta < minDelta) return null
    let d = clamp(deltaSec, minDelta, maxDelta)
    if (snapEnabled) {
      const snappedStart = snapPointValue(orig.start + d, points, threshold)
      d = clamp(snappedStart - orig.start, minDelta, maxDelta)
    }
    d = round3(d)
    if (Math.abs(d) < 1e-4) return null
    next = {
      ...current,
      start: round3(orig.start + d),
      in: round3(orig.in + d),
      duration: round3(orig.duration - d),
    }
  } else {
    const sourceDur = Number(current.source?.duration)
    const maxBySource = Number.isFinite(sourceDur) && sourceDur > 0 ? sourceDur - orig.in : orig.duration
    const maxByNext = nextBound - orig.start
    const maxDur = Math.min(maxBySource, maxByNext)
    if (maxDur < MIN_CLIP) return null
    let d = clamp(deltaSec, MIN_CLIP - orig.duration, maxDur - orig.duration)
    if (snapEnabled) {
      const snappedEnd = snapPointValue(orig.start + orig.duration + d, points, threshold)
      d = clamp(snappedEnd - (orig.start + orig.duration), MIN_CLIP - orig.duration, maxDur - orig.duration)
    }
    d = round3(d)
    if (Math.abs(d) < 1e-4) return null
    next = { ...current, duration: round3(orig.duration + d) }
  }

  const clips = track.clips.map((c) => (c.id === orig.id ? next : c)).sort((a, b) => a.start - b.start)
  return replaceTrack(prev, track.id, { ...track, clips })
}

function mediaFromPath(path: string | undefined, pid: string): string | undefined {
  if (!path) return undefined
  const p = path.replace(/\\/g, '/')
  if (p.startsWith('/api/')) return p
  if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) return mediaUrl(mediaPath(p, pid))
  return mediaUrl(`/api/media/${encodeURIComponent(pid)}/${p.replace(/^\.\//, '')}`)
}

function sourceUrl(source: EditSource, pid: string): string | undefined {
  if (source.url) return mediaUrl(source.url)
  return mediaFromPath(source.rel_path || source.video_path, pid)
}

function resolveClipUrl(clip: EditClip, sources: EditSource[], pid: string): string | undefined {
  const src = clip.source
  const found = sources.find((s) => s.id === src.clip_id)
  const direct = typeof src.url === 'string' && src.url ? src.url : found?.url
  if (direct) return mediaUrl(direct)
  if (src.path) return mediaFromPath(src.path, pid)
  if (found?.rel_path) return mediaFromPath(found.rel_path, pid)
  if (found?.video_path) return mediaFromPath(found.video_path, pid)
  return undefined
}

function renderFileUrl(file: EditRenderFile, pid: string): string | undefined {
  if (file.url) return mediaUrl(file.url)
  if (file.rel_path) return mediaFromPath(file.rel_path, pid)
  if (file.path) return mediaUrl(mediaPath(file.path, pid))
  return undefined
}

function baseName(path?: string | null): string {
  if (!path) return ''
  const parts = path.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] ?? ''
}

function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fmtSecs(sec: number): string {
  if (!Number.isFinite(sec)) return '—'
  return `${sec.toFixed(sec >= 600 ? 0 : 1)}s`
}

function fmtTime(sec: number, decimals = 0): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const m = Math.floor(s / 60)
  const r = s - m * 60
  const width = 2 + (decimals > 0 ? decimals + 1 : 0)
  return `${String(m).padStart(2, '0')}:${r.toFixed(decimals).padStart(width, '0')}`
}

function chooseTickStep(zoom: number): number {
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  for (const s of steps) {
    if (s * zoom >= 64) return s
  }
  return steps[steps.length - 1]
}

function saveMeta(state: SaveState, lastSavedAt: number | null): { tone: Tone; label: string } {
  switch (state) {
    case 'dirty':
      return { tone: 'warn', label: '未保存' }
    case 'saving':
      return { tone: 'info', label: '保存中…' }
    case 'saved':
      return {
        tone: 'success',
        label: `已保存${lastSavedAt ? ` ${new Date(lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}`,
      }
    case 'error':
      return { tone: 'danger', label: '保存失败' }
    case 'conflict':
      return { tone: 'danger', label: '版本冲突' }
    default:
      return { tone: 'neutral', label: '未修改' }
  }
}

/** 与字幕台的 SubtitleOverlay 保持同一套描边观感。 */
function outlineShadow(px: number, color: string): string | undefined {
  if (!(px > 0)) return undefined
  const d = Math.max(0.5, px)
  const c = color || '#000000'
  return [
    `${d}px 0 0 ${c}`,
    `-${d}px 0 0 ${c}`,
    `0 ${d}px 0 ${c}`,
    `0 -${d}px 0 ${c}`,
    `${d}px ${d}px 0 ${c}`,
    `-${d}px ${d}px 0 ${c}`,
    `${d}px -${d}px 0 ${c}`,
    `-${d}px -${d}px 0 ${c}`,
  ].join(', ')
}

/* ------------------------------------------------------------ 素材库（左侧） */

interface SourceLibraryProps {
  pid: string
  sources: EditSource[]
  loading: boolean
  error: string | null
  selectedCount: number
  pickedIds: Set<string>
  allPicked: boolean
  somePicked: boolean
  batchBusy: boolean
  onAdd: (source: EditSource) => void
  onTogglePick: (id: string, checked: boolean) => void
  onSelectAllPicked: () => void
  onClearPicked: () => void
  onAddPicked: () => void
  onDragStart: (e: ReactDragEvent<HTMLElement>, source: EditSource) => void
  onRetry: () => void
}

const SourceLibrary = memo(function SourceLibrary({
  pid,
  sources,
  loading,
  error,
  selectedCount,
  pickedIds,
  allPicked,
  somePicked,
  batchBusy,
  onAdd,
  onTogglePick,
  onSelectAllPicked,
  onClearPicked,
  onAddPicked,
  onDragStart,
  onRetry,
}: SourceLibraryProps): JSX.Element {
  const pickedCount = pickedIds.size
  return (
    <aside className="edit-card edit-library" aria-label="素材库">
      <div className="edit-library__head">
        <div>
          <h2 className="edit-section-title">
            <Icon name="film" size={15} /> 素材库
          </h2>
          <div className="edit-library__sub">
            片段 {sources.length} · 已选版本 {selectedCount}
            {pickedCount ? ` · 勾选 ${pickedCount}` : ''}
          </div>
          {sources.length > 0 ? (
            <Checkbox
              checked={allPicked}
              indeterminate={somePicked && !allPicked}
              onChange={(checked) => (checked ? onSelectAllPicked() : onClearPicked())}
              label="全选素材"
              ariaLabel="全选素材"
              disabled={loading}
            />
          ) : null}
        </div>
        <IconButton icon="refresh" label="刷新素材库" size="sm" onClick={onRetry} disabled={loading} />
      </div>

      {pickedCount > 0 ? (
        <BatchBar
          count={pickedCount}
          total={sources.length}
          label="个素材"
          actions={[
            {
              key: 'add-picked',
              label: '加入时间线',
              icon: 'plus',
              variant: 'primary',
              onClick: onAddPicked,
              disabled: batchBusy,
              title: '把勾选素材按 segment 顺序追加到时间线末尾（已在时间线的跳过）',
            },
          ]}
          onClear={onClearPicked}
          onSelectAll={onSelectAllPicked}
          allSelected={allPicked}
          someSelected={somePicked}
          sticky={false}
          hint="按 segment 顺序追加；缺文件、缺时长或已在时间线的素材会跳过。"
        />
      ) : null}

      {error ? (
        <InlineNote tone="warn">
          <div className="edit-banner__row">
            <span>素材库加载失败：{error}</span>
            <Button size="sm" variant="secondary" icon="refresh" onClick={onRetry}>
              重试
            </Button>
          </div>
        </InlineNote>
      ) : null}

      {loading && !sources.length ? (
        <div className="edit-library__loading">
          <Spinner size={16} /> 加载素材库…
        </div>
      ) : sources.length === 0 ? (
        <EmptyState compact icon="film" title="暂无片段" description="先在「视频与时间线」为段生成并选中视频片段。" />
      ) : (
        <div className="edit-library__list">
          {sources.map((s) => {
            const url = sourceUrl(s, pid)
            const thumb = url ? `${url}#t=0.1` : undefined
            const dur = Number(s.duration_sec)
            const picked = pickedIds.has(s.id)
            return (
              <div
                key={s.id}
                role="button"
                tabIndex={0}
                className={cls('edit-source', s.selected && 'is-selected', s.exists === false && 'is-missing')}
                style={picked ? { borderColor: 'var(--accent-border)', boxShadow: '0 0 0 1px var(--accent-border)' } : undefined}
                draggable
                onDragStart={(e) => onDragStart(e, s)}
                onClick={() => onAdd(s)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onAdd(s)
                  }
                }}
                title={
                  s.exists === false
                    ? '源文件缺失：无法加入时间线（请先重跑该段视频）'
                    : '点击添加到时间线末尾，或拖拽到时间线指定位置；勾选可批量加入'
                }
              >
                <span
                  className="edit-source__pick"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <Checkbox
                    checked={picked}
                    onChange={(checked) => onTogglePick(s.id, checked)}
                    ariaLabel={`勾选素材 ${s.segment_code ?? s.id}`}
                  />
                </span>
                <span className="edit-source__thumbwrap">
                  {thumb ? (
                    <video className="edit-source__thumb" src={thumb} muted preload="metadata" playsInline />
                  ) : (
                    <span className="edit-source__thumb edit-source__thumb--empty">
                      <Icon name="film" size={18} />
                    </span>
                  )}
                  {Number.isFinite(dur) && dur > 0 ? <span className="edit-source__dur">{fmtSecs(dur)}</span> : null}
                </span>
                <span className="edit-source__body">
                  <span className="edit-source__top">
                    <span className="edit-source__code">{s.segment_code ?? s.id.slice(0, 10)}</span>
                    {s.version != null ? <span className="edit-source__ver">v{s.version}</span> : null}
                    <Badge tone={s.selected ? 'success' : 'neutral'} size="sm">
                      {s.selected ? '已选' : '未选'}
                    </Badge>
                    {s.exists === false ? (
                      <Badge tone="danger" size="sm">
                        缺文件
                      </Badge>
                    ) : null}
                  </span>
                  {s.segment_title ? <span className="edit-source__title">{s.segment_title}</span> : null}
                  <span className="edit-source__file" title={s.rel_path || s.video_path || ''}>
                    {baseName(s.rel_path || s.video_path) || '—'}
                  </span>
                </span>
                <span className="edit-source__add" aria-hidden="true">
                  <Icon name="plus" size={14} />
                </span>
              </div>
            )
          })}
        </div>
      )}

      <div className="edit-library__hint">
        <Icon name="info" size={13} /> 点击追加到轨道末尾；拖拽到时间线可定位；勾选素材后可批量加入。当前只展示项目 clips 表里的片段。
      </div>
    </aside>
  )
})

/* ------------------------------------------------------------------ 刻度尺 */

interface TimelineRulerProps {
  duration: number
  zoom: number
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}

const TimelineRuler = memo(function TimelineRuler({ duration, zoom, onPointerDown }: TimelineRulerProps): JSX.Element {
  const step = chooseTickStep(zoom)
  const ticks = useMemo(() => {
    const out: number[] = []
    const count = Math.min(Math.ceil(duration / step), 2000)
    for (let i = 0; i <= count; i += 1) out.push(round3(i * step))
    return out
  }, [duration, step])
  const minor = Math.max(4, (step * zoom) / 5)
  const major = Math.max(8, step * zoom)
  const decimals = step < 0.5 ? 2 : step < 1 ? 1 : 0
  return (
    <div
      className="edit-ruler"
      style={{
        width: duration * zoom,
        backgroundImage: `repeating-linear-gradient(90deg, var(--border-strong) 0 1px, transparent 1px ${minor}px), repeating-linear-gradient(90deg, var(--border-strong) 0 1px, transparent 1px ${major}px)`,
        backgroundSize: '100% 5px, 100% 9px',
        backgroundPosition: 'left bottom, left bottom',
        backgroundRepeat: 'no-repeat, no-repeat',
      }}
      onPointerDown={onPointerDown}
    >
      {ticks.map((t) => (
        <span key={t} className="edit-ruler__label" style={{ left: t * zoom }}>
          {fmtTime(t, decimals)}
        </span>
      ))}
    </div>
  )
})

/* ------------------------------------------------------------------ 页面 */

export function EditPage(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const { toast } = app
  const pid = route.segments[1] ?? ''
  const epRaw = Number(route.query.get('ep') || '1')
  const ep = Number.isFinite(epRaw) && epRaw > 0 ? Math.floor(epRaw) : 1

  useShellScope({ scopeLabel: '视频剪辑台' })

  const [doc, setDoc] = useState<EditDoc | null>(null)
  const [version, setVersion] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<ApiError | null>(null)

  const [sources, setSources] = useState<EditSource[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [sourcesError, setSourcesError] = useState<string | null>(null)

  const [subtitlesDoc, setSubtitlesDoc] = useState<SubtitleDoc | null>(null)
  const [cardsDoc, setCardsDoc] = useState<CardsDoc | null>(null)
  const [overlayNote, setOverlayNote] = useState<string | null>(null)

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null)
  const [playhead, setPlayhead] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [zoom, setZoom] = useState(80)
  const [snap, setSnap] = useState(true)

  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)
  const [conflict, setConflict] = useState(false)
  const [undoCount, setUndoCount] = useState(0)
  const [redoCount, setRedoCount] = useState(0)

  const [renderBusy, setRenderBusy] = useState(false)
  const [renderError, setRenderError] = useState<ApiError | null>(null)
  const [renderResult, setRenderResult] = useState<EditRenderResp | null>(null)
  const [renderElapsed, setRenderElapsed] = useState(0)

  const [videoMeta, setVideoMeta] = useState<VideoMeta | null>(null)
  const [videoError, setVideoError] = useState<string | null>(null)
  const [viewport, setViewport] = useState({ w: 0, h: 0 })
  const [draggingClipId, setDraggingClipId] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState<string | null>(null)

  /* ------------------------------------------------------------ refs */
  const docRef = useRef<EditDoc | null>(null)
  const sourcesRef = useRef<EditSource[]>([])
  const zoomRef = useRef(80)
  const scrollLeftRef = useRef(0)
  const versionRef = useRef<number | null>(null)
  const dirtyRef = useRef(false)
  const revisionRef = useRef(0)
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(true))
  const saveEpochRef = useRef(0)
  const saveTimerRef = useRef<number | null>(null)
  const conflictRef = useRef(false)
  const doSaveRef = useRef<() => Promise<boolean>>(async () => false)
  const playheadRef = useRef(0)
  const playingRef = useRef(false)
  const playBaseRef = useRef(0)
  const totalRef = useRef(0)
  const undoStack = useRef<EditDoc[]>([])
  const redoStack = useRef<EditDoc[]>([])
  const selectedRef = useRef<string | null>(null)
  const snapRef = useRef(true)
  const pidRef = useRef(pid)
  const contentRef = useRef<HTMLDivElement>(null)
  const scrollElRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const syncVideoRef = useRef<(t: number) => void>(() => undefined)
  const loadSeqRef = useRef(0)
  const sourceSeqRef = useRef(0)
  const overlaySeqRef = useRef(0)
  const lastPaintRef = useRef(0)
  const batchBusyRef = useRef(false)

  /* --------------------------------------------------------- 派生数据 */
  const mainTrack = useMemo(() => firstVideoTrack(doc), [doc])
  const clips = mainTrack ? mainTrack.clips : EMPTY_CLIPS
  const totalDuration = useMemo(() => timelineEnd(clips), [clips])
  const selectedCount = useMemo(() => sources.filter((s) => s.selected).length, [sources])
  const hasDoc = doc != null

  /* ------------------------------------------------------ 批量选择 */
  const clipIds = useMemo(() => clips.map((c) => c.id), [clips])
  const clipSel = useBatchSelection(clipIds)
  const {
    selected: clipSelected,
    selectedIds: clipSelectedIds,
    toggle: toggleClip,
    selectAll: selectAllClips,
    clear: clearClipSelection,
    setSelected: setClipSelected,
    allSelected: allClipsSelected,
    someSelected: someClipsSelected,
  } = clipSel
  const sourceIds = useMemo(() => sources.map((s) => s.id), [sources])
  const sourceSel = useBatchSelection(sourceIds)
  const {
    selected: sourcePicked,
    toggle: toggleSource,
    selectAll: selectAllSources,
    clear: clearSourceSelection,
    allSelected: allSourcesPicked,
    someSelected: someSourcesPicked,
  } = sourceSel
  const contentDuration = Math.max(totalDuration + 2, 15)
  const contentWidth = contentDuration * zoom
  const activeClip = useMemo(() => findClipAt(clips, playhead), [clips, playhead])
  const clipAtPlayhead = activeClip
  const firstClip = clips.length ? clips[0] : null
  const firstClipSource = useMemo(
    () => (firstClip?.source.clip_id ? sources.find((s) => s.id === firstClip.source.clip_id) : undefined),
    [firstClip, sources],
  )
  const activeSource = useMemo(
    () => (activeClip?.source.clip_id ? sources.find((s) => s.id === activeClip.source.clip_id) : undefined),
    [activeClip, sources],
  )
  const activeUrl = useMemo(() => (activeClip ? resolveClipUrl(activeClip, sources, pid) : undefined), [activeClip, sources, pid])
  const previewAspect = useMemo(() => {
    // 后端渲染画布取第一条视频轨首段源尺寸（fit_canvas 保持比例）；预览跟随它，
    // 其他比例的片段在框内留黑边，才与导出成片一致。
    const firstW = Number(firstClipSource?.width ?? 0)
    const firstH = Number(firstClipSource?.height ?? 0)
    if (firstW > 0 && firstH > 0) return firstW / firstH
    const w = Number(activeSource?.width ?? videoMeta?.w ?? 0)
    const h = Number(activeSource?.height ?? videoMeta?.h ?? 0)
    if (w > 0 && h > 0) return w / h
    const fallback = sources.find((s) => Number(s.width) > 0 && Number(s.height) > 0)
    if (fallback) return Number(fallback.width) / Number(fallback.height)
    return 9 / 16
  }, [firstClipSource, activeSource, videoMeta, sources])
  const frame = useMemo(() => {
    const W = viewport.w
    const H = viewport.h
    if (!(W > 0) || !(H > 0)) return null
    let w = W
    let h = W / previewAspect
    if (h > H) {
      h = H
      w = H * previewAspect
    }
    return { w: Math.max(0, Math.floor(w)), h: Math.max(0, Math.floor(h)) }
  }, [viewport, previewAspect])
  const activeCues = useMemo(
    () => (subtitlesDoc?.cues ?? []).filter((c) => playhead >= c.start && playhead < c.end),
    [subtitlesDoc, playhead],
  )
  const activeCards = useMemo(
    () =>
      (cardsDoc?.cards ?? []).filter(
        (c) =>
          c.visible !== false &&
          ((c.text ?? '').trim() !== '' || (c.title ?? '').trim() !== '') &&
          playhead >= c.start &&
          playhead < c.end,
      ),
    [cardsDoc, playhead],
  )
  const selectedClip = useMemo(
    () => (selectedClipId ? clips.find((c) => c.id === selectedClipId) ?? null : null),
    [clips, selectedClipId],
  )
  const subtitleCount = subtitlesDoc?.cues?.length ?? 0
  const cardCount = cardsDoc?.cards?.length ?? 0
  const save = saveMeta(saveState, lastSavedAt)
  const canExport = hasDoc && totalDuration > 0 && !renderBusy && !conflict && batchBusy === null
  const subStyle = subtitlesDoc?.style
  const subScale = frame ? frame.w / 1080 : 1
  const subFontSize = Math.max(6, num(subStyle?.font_size, 48) * subScale)
  const subMargin = Math.max(0, num(subStyle?.margin_v, 80) * subScale)
  const subShadow = outlineShadow(num(subStyle?.outline, 2) * subScale, subStyle?.outline_color ?? '#000000')
  const subFontName = String(subStyle?.font ?? 'Microsoft YaHei').replace(/["']/g, '').trim() || 'Microsoft YaHei'
  const subFontFamily = `"${subFontName}", "Microsoft YaHei", "PingFang SC", sans-serif`
  const subAlignment = num(subStyle?.alignment, 2)
  const subAlign: 'left' | 'center' | 'right' =
    subAlignment === 1 || subAlignment === 4 || subAlignment === 7
      ? 'left'
      : subAlignment === 3 || subAlignment === 6 || subAlignment === 9
        ? 'right'
        : 'center'
  const subPosition =
    subStyle?.position === 'top' ? 'top' : subStyle?.position === 'middle' ? 'middle' : 'bottom'

  /* ------------------------------------------------------ 同步 refs */
  useEffect(() => {
    sourcesRef.current = sources
  }, [sources])
  useEffect(() => {
    selectedRef.current = selectedClipId
  }, [selectedClipId])
  useEffect(() => {
    snapRef.current = snap
  }, [snap])
  useEffect(() => {
    pidRef.current = pid
  }, [pid])
  useEffect(() => {
    totalRef.current = totalDuration
  }, [totalDuration])
  useEffect(() => {
    zoomRef.current = zoom
  }, [zoom])

  /* ------------------------------------------------------ 保存 / 历史 */
  const syncHistory = useCallback(() => {
    setUndoCount(undoStack.current.length)
    setRedoCount(redoStack.current.length)
  }, [])

  const scheduleSave = useCallback(() => {
    if (conflictRef.current) return
    if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void doSaveRef.current()
    }, SAVE_DEBOUNCE_MS)
  }, [])

  const doSave = useCallback((): Promise<boolean> => {
    if (!pid || conflictRef.current) return Promise.resolve(false)
    if (!dirtyRef.current) return Promise.resolve(true)
    if (saveTimerRef.current != null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const epoch = saveEpochRef.current
    const run = async (): Promise<boolean> => {
      // 切项目/集后，旧请求不得写入新页面的状态，也不能把新 doc 存到旧 pid。
      if (epoch !== saveEpochRef.current) return false
      if (conflictRef.current) return false
      if (!dirtyRef.current) return true
      const current = docRef.current
      if (!current) return false
      const rev = revisionRef.current
      setSaveState('saving')
      setSaveError(null)
      let ok = false
      try {
        const payload: EditDoc = {
          ...current,
          view: { ...(current.view ?? {}), zoom: zoomRef.current, scroll: scrollLeftRef.current },
        }
        const res = await saveEdit(pid, ep, payload, versionRef.current)
        if (epoch !== saveEpochRef.current) return false
        if (typeof res?.version === 'number') {
          versionRef.current = res.version
          setVersion(res.version)
        }
        setLastSavedAt(Date.now())
        if (revisionRef.current === rev) {
          dirtyRef.current = false
          setSaveState('saved')
        } else {
          dirtyRef.current = true
          setSaveState('dirty')
        }
        ok = true
      } catch (e) {
        if (epoch !== saveEpochRef.current) return false
        const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          conflictRef.current = true
          setConflict(true)
          setSaveState('conflict')
          setSaveError(`${err.code}：${err.message}`)
        } else {
          setSaveState('error')
          setSaveError(`${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`)
        }
        ok = false
      } finally {
        if (epoch === saveEpochRef.current && ok && dirtyRef.current && !conflictRef.current) scheduleSave()
      }
      return ok
    }
    const p = saveChainRef.current.then(run, run)
    saveChainRef.current = p
    return p
  }, [pid, ep, scheduleSave])

  useEffect(() => {
    doSaveRef.current = doSave
  }, [doSave])

  const commit = useCallback(
    (updater: (prev: EditDoc) => EditDoc | null, history = true) => {
      if (batchBusyRef.current) return
      const prev = docRef.current
      if (!prev) return
      const next = updater(prev)
      if (!next || next === prev) return
      if (history) {
        undoStack.current.push(prev)
        if (undoStack.current.length > 80) undoStack.current.shift()
        redoStack.current = []
        syncHistory()
      }
      docRef.current = next
      setDoc(next)
      revisionRef.current += 1
      dirtyRef.current = true
      if (!conflictRef.current) {
        setSaveState('dirty')
        scheduleSave()
      }
    },
    [scheduleSave, syncHistory],
  )

  const restoreDoc = useCallback(
    (next: EditDoc) => {
      docRef.current = next
      setDoc(next)
      revisionRef.current += 1
      dirtyRef.current = true
      if (!conflictRef.current) {
        setSaveState('dirty')
        scheduleSave()
      }
      setSelectedClipId((id) => (id && next.tracks.some((t) => t.clips.some((c) => c.id === id)) ? id : null))
    },
    [scheduleSave],
  )

  const undo = useCallback(() => {
    if (batchBusyRef.current) return
    const prev = undoStack.current.pop()
    if (!prev) return
    const current = docRef.current
    if (current) {
      redoStack.current.push(current)
      if (redoStack.current.length > 80) redoStack.current.shift()
    }
    restoreDoc(prev)
    syncHistory()
  }, [restoreDoc, syncHistory])

  const redo = useCallback(() => {
    if (batchBusyRef.current) return
    const next = redoStack.current.pop()
    if (!next) return
    const current = docRef.current
    if (current) {
      undoStack.current.push(current)
      if (undoStack.current.length > 80) undoStack.current.shift()
    }
    restoreDoc(next)
    syncHistory()
  }, [restoreDoc, syncHistory])

  /* ------------------------------------------------------ 数据加载 */
  const loadOverlays = useCallback(async () => {
    if (!pid || isDemoProjectId(pid)) return
    const seq = ++overlaySeqRef.current
    const [subRes, cardRes] = await Promise.allSettled([getSubtitlesDoc(pid, ep), getCardsDoc(pid, ep)])
    if (seq !== overlaySeqRef.current) return
    const notes: string[] = []
    if (subRes.status === 'fulfilled') {
      setSubtitlesDoc(normalizeSubtitleDoc(subRes.value))
    } else {
      setSubtitlesDoc(null)
      notes.push(isMissingEndpoint(subRes.reason) ? '字幕接口未就绪（只读叠加不可用）' : `字幕加载失败：${errorText(subRes.reason)}`)
    }
    if (cardRes.status === 'fulfilled') {
      setCardsDoc(normalizeCardsDoc(cardRes.value))
    } else {
      setCardsDoc(null)
      notes.push(isMissingEndpoint(cardRes.reason) ? '卡片接口未就绪（只读叠加不可用）' : `卡片加载失败：${errorText(cardRes.reason)}`)
    }
    setOverlayNote(notes.length ? notes.join('；') : null)
  }, [pid, ep])

  const loadSources = useCallback(
    async (silent = false) => {
      if (!pid || isDemoProjectId(pid)) {
        sourcesRef.current = []
        setSources([])
        setSourcesLoading(false)
        return
      }
      const seq = ++sourceSeqRef.current
      if (!silent) setSourcesLoading(true)
      try {
        const res = await getEditSources(pid, ep)
        if (seq !== sourceSeqRef.current) return
        const items = normalizeSources(res)
        sourcesRef.current = items
        setSources(items)
        setSourcesError(null)
      } catch (e) {
        if (seq !== sourceSeqRef.current) return
        sourcesRef.current = []
        setSources([])
        setSourcesError(errorText(e))
      } finally {
        if (seq === sourceSeqRef.current) setSourcesLoading(false)
      }
    },
    [pid, ep],
  )

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    if (!pid) {
      setLoading(false)
      setLoadError(new ApiError('E_VALIDATION', '缺少项目 ID'))
      return
    }
    if (saveTimerRef.current != null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    saveEpochRef.current += 1
    saveChainRef.current = Promise.resolve(true)
    overlaySeqRef.current += 1
    sourceSeqRef.current += 1
    dirtyRef.current = false
    revisionRef.current = 0
    playingRef.current = false
    setPlaying(false)
    videoRef.current?.pause()
    setLoading(true)
    setLoadError(null)
    setRenderError(null)
    setRenderResult(null)
    setRenderBusy(false)
    setVideoError(null)
    setVideoMeta(null)
    setSelectedClipId(null)
    setBatchBusy(null)
    batchBusyRef.current = false
    clearClipSelection()
    clearSourceSelection()
    docRef.current = null
    setDoc(null)
    versionRef.current = null
    setVersion(null)
    sourcesRef.current = []
    setSources([])
    setSourcesError(null)
    setSubtitlesDoc(null)
    setCardsDoc(null)
    setOverlayNote(null)
    undoStack.current = []
    redoStack.current = []
    syncHistory()
    conflictRef.current = false
    setConflict(false)
    setSaveState('idle')
    setSaveError(null)
    setLastSavedAt(null)

    if (isDemoProjectId(pid)) {
      setSourcesLoading(false)
      setLoading(false)
      setLoadError(
        new ApiError('E_DEMO', '演示项目没有后端剪辑文档，本页仅对真实项目开放', {
          fix: '请打开一个真实项目后进入视频剪辑台',
        }),
      )
      return
    }

    setSourcesLoading(true)
    const overlaysPromise = loadOverlays()
    const sourcesPromise = loadSources(true)
    try {
      const editRes = await getEdit(pid, ep)
      if (seq !== loadSeqRef.current) return
      const normalized = normalizeDoc(editRes?.doc, ep)
      docRef.current = normalized
      setDoc(normalized)
      const v = typeof editRes?.version === 'number' ? editRes.version : null
      versionRef.current = v
      setVersion(v)
      const z = clamp(Number(normalized.view?.zoom ?? 80) || 80, 20, 240)
      zoomRef.current = z
      setZoom(z)
      scrollLeftRef.current = 0
      if (scrollElRef.current) scrollElRef.current.scrollLeft = 0
      dirtyRef.current = false
      revisionRef.current = 0
      playheadRef.current = 0
      setPlayhead(0)
    } catch (e) {
      if (seq !== loadSeqRef.current) return
      docRef.current = null
      setDoc(null)
      setLoadError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      if (seq === loadSeqRef.current) {
        await Promise.allSettled([overlaysPromise, sourcesPromise])
        setLoading(false)
      }
    }
  }, [pid, ep, loadOverlays, loadSources, syncHistory, clearClipSelection, clearSourceSelection])

  useEffect(() => {
    void load()
  }, [load])

  const retrySources = useCallback(() => {
    void loadSources()
  }, [loadSources])

  const retrySave = useCallback(async () => {
    const ok = await doSave()
    if (ok) toast('已保存', { tone: 'success' })
    else if (conflictRef.current) toast('保存冲突', { tone: 'danger', detail: '请重新加载时间线' })
    else toast('保存失败', { tone: 'danger', detail: '请查看页面上的保存错误提示' })
  }, [doSave, toast])

  const handleReload = useCallback(() => {
    if (batchBusyRef.current) {
      toast('批量操作进行中，请稍候再重新加载', { tone: 'warn' })
      return
    }
    if (dirtyRef.current && !conflictRef.current) {
      if (!window.confirm('有未保存的修改，确定放弃并重新加载？')) return
    }
    void load()
  }, [load])

  /* ------------------------------------------------------ 缩放 / 播放 */
  const setZoomValue = useCallback((value: number) => {
    const z = clamp(Math.round(value), 20, 240)
    zoomRef.current = z
    setZoom(z)
  }, [])

  const fitZoom = useCallback(() => {
    const el = scrollElRef.current
    const width = el ? el.clientWidth - 28 : 0
    const total = totalRef.current
    if (width > 0 && total > 0) setZoomValue(clamp(width / (total + 2), 20, 240))
    else setZoomValue(80)
  }, [setZoomValue])

  const syncVideo = useCallback((t: number) => {
    const v = videoRef.current
    if (!v) return
    const track = docRef.current ? firstVideoTrack(docRef.current) : null
    const clip = track ? findClipAt(track.clips, t) : null
    if (!clip) {
      if (!v.paused) v.pause()
      return
    }
    const url = resolveClipUrl(clip, sourcesRef.current, pidRef.current)
    if (!url) {
      if (!v.paused) v.pause()
      return
    }
    if (v.dataset.src !== url) {
      v.dataset.src = url
      v.src = url
      v.load()
      return
    }
    const targetRaw = clip.in + (t - clip.start)
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null
    const target = dur != null ? Math.max(0, Math.min(targetRaw, dur - 0.02)) : Math.max(0, targetRaw)
    if (playingRef.current) {
      if (v.ended) {
        if (dur == null || target < dur - 0.05) {
          try {
            v.currentTime = target
          } catch {
            /* ignore */
          }
          void v.play().catch(() => undefined)
        }
      } else {
        if (v.paused) void v.play().catch(() => undefined)
        if (Math.abs(v.currentTime - target) > 0.3) {
          try {
            v.currentTime = target
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      if (!v.paused) v.pause()
      if (Math.abs(v.currentTime - target) > 0.04) {
        try {
          v.currentTime = target
        } catch {
          /* ignore */
        }
      }
    }
  }, [])

  useEffect(() => {
    syncVideoRef.current = syncVideo
  }, [syncVideo])

  const stopPlayback = useCallback(() => {
    playingRef.current = false
    setPlaying(false)
    videoRef.current?.pause()
  }, [])

  const startPlayback = useCallback(() => {
    const end = totalRef.current
    if (!(end > 0)) return
    let from = playheadRef.current
    if (from >= end - 0.01) {
      from = 0
      playheadRef.current = 0
      setPlayhead(0)
    }
    playBaseRef.current = performance.now() - from * 1000
    playingRef.current = true
    setPlaying(true)
    syncVideoRef.current(from)
  }, [])

  const togglePlay = useCallback(() => {
    if (playingRef.current) stopPlayback()
    else startPlayback()
  }, [startPlayback, stopPlayback])

  const seekTo = useCallback((t: number) => {
    const end = totalRef.current
    const clamped = clamp(t, 0, end)
    playheadRef.current = clamped
    setPlayhead(clamped)
    if (playingRef.current) playBaseRef.current = performance.now() - clamped * 1000
    syncVideoRef.current(clamped)
  }, [])

  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = (now: number) => {
      if (!playingRef.current) return
      const t = (now - playBaseRef.current) / 1000
      const end = totalRef.current
      if (t >= end) {
        playheadRef.current = end
        setPlayhead(end)
        stopPlayback()
        syncVideoRef.current(end)
        return
      }
      playheadRef.current = t
      if (now - lastPaintRef.current >= 30) {
        lastPaintRef.current = now
        setPlayhead(t)
      }
      syncVideoRef.current(t)
      raf = window.requestAnimationFrame(tick)
    }
    raf = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(raf)
  }, [playing, stopPlayback])

  useEffect(() => {
    if (playheadRef.current > totalDuration) seekTo(totalDuration)
  }, [totalDuration, seekTo])

  useEffect(() => {
    syncVideoRef.current(playheadRef.current)
  }, [activeClip, activeUrl, sources])

  useEffect(() => {
    setVideoError(null)
    setVideoMeta(null)
  }, [activeUrl])

  const handleLoadedMetadata = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    setVideoMeta({ w: v.videoWidth, h: v.videoHeight })
    const track = docRef.current ? firstVideoTrack(docRef.current) : null
    const clip = track ? findClipAt(track.clips, playheadRef.current) : null
    if (clip) {
      const targetRaw = clip.in + (playheadRef.current - clip.start)
      const max = Number.isFinite(v.duration) && v.duration > 0 ? v.duration - 0.02 : targetRaw
      try {
        v.currentTime = Math.max(0, Math.min(targetRaw, max))
      } catch {
        /* ignore */
      }
    }
    if (playingRef.current) void v.play().catch(() => undefined)
  }, [])

  const handleVideoError = useCallback(() => {
    setVideoError('视频片段加载失败：源文件缺失或格式不受支持')
  }, [])

  /* ------------------------------------------------------ 视口尺寸 */
  useEffect(() => {
    if (!hasDoc) return
    const el = viewportRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(rect.width)
      const h = Math.round(rect.height)
      setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasDoc])

  useEffect(() => {
    if (!playing) return
    const el = scrollElRef.current
    if (!el) return
    const x = playhead * zoom
    const left = el.scrollLeft
    const right = left + el.clientWidth
    if (x < left + 20 || x > right - 40) {
      el.scrollLeft = Math.max(0, x - el.clientWidth * 0.3)
    }
  }, [playhead, playing, zoom])

  useEffect(() => {
    if (!selectedClipId) return
    const exists = doc ? doc.tracks.some((t) => t.clips.some((c) => c.id === selectedClipId)) : false
    if (!exists) setSelectedClipId(null)
  }, [doc, selectedClipId])

  /* ------------------------------------------------------ 素材操作 */
  const addSourceAt = useCallback(
    (source: EditSource, at?: number) => {
      if (batchBusyRef.current) return
      if (source.exists === false) {
        toast('源文件缺失，无法加入时间线', {
          tone: 'danger',
          detail: `${source.segment_code ?? source.id} 的视频文件不在项目目录内，请先重跑该段视频`,
        })
        return
      }
      const duration = Number(source.duration_sec)
      if (!(duration > 0)) {
        toast('该片段缺少时长，无法加入时间线', {
          tone: 'warn',
          detail: `${source.segment_code ?? source.id} 的 duration_sec 为空`,
        })
        return
      }
      const prev = docRef.current
      const track = prev ? firstVideoTrack(prev) : null
      if (!prev || !track) return
      const tail = timelineEnd(track.clips)
      const overlaps = (start: number) =>
        track.clips.some((c) => start < c.start + c.duration - 1e-6 && start + duration > c.start + 1e-6)
      let start = at == null ? tail : Math.max(0, at)
      let appended = false
      if (overlaps(start)) {
        start = tail
        appended = true
      }
      if (overlaps(start)) {
        toast('无法添加片段', { tone: 'warn', detail: '目标位置与现有片段重叠，轨道末尾也不可用' })
        return
      }
      const clip = makeClip(source, start, duration)
      commit((d) => {
        const tr = firstVideoTrack(d)
        if (!tr) return null
        return replaceTrack(d, tr.id, {
          ...tr,
          clips: [...tr.clips, clip].sort((a, b) => a.start - b.start),
        })
      })
      setSelectedClipId(clip.id)
      if (appended) toast('目标位置与现有片段重叠，已追加到轨道末尾', { tone: 'info' })
    },
    [commit, toast],
  )

  const generateFromSelected = useCallback(() => {
    if (batchBusyRef.current) return
    const selected = sourcesRef.current
      .filter((s) => s.selected && s.exists !== false && Number(s.duration_sec) > 0)
      .sort(compareSources)
    if (!selected.length) {
      toast('没有可用的已选片段', {
        tone: 'warn',
        detail: '请先在「视频与时间线」为段选择片段版本（需有时长）',
      })
      return
    }
    const prev = docRef.current
    const track = prev ? firstVideoTrack(prev) : null
    if (!prev || !track) return
    const existing = new Set(
      track.clips.map((c) => c.source?.clip_id).filter((x): x is string => typeof x === 'string'),
    )
    const toAdd = selected.filter((s) => !existing.has(s.id))
    if (!toAdd.length) {
      toast('已选片段均已在时间线中', { tone: 'info' })
      return
    }
    let cursor = timelineEnd(track.clips)
    const newClips: EditClip[] = []
    for (const s of toAdd) {
      const duration = Number(s.duration_sec)
      newClips.push(makeClip(s, cursor, duration))
      cursor += duration
    }
    commit((d) => {
      const tr = firstVideoTrack(d)
      if (!tr) return null
      return replaceTrack(d, tr.id, {
        ...tr,
        clips: [...tr.clips, ...newClips].sort((a, b) => a.start - b.start),
      })
    })
    toast(`已从已选片段生成 ${newClips.length} 个片段`, {
      tone: 'success',
      detail: track.clips.length ? '已追加到时间线末尾' : '按 segment 顺序累加起始时间',
    })
  }, [commit, toast])

  /** 把素材库里勾选的素材批量追加到时间线末尾（已在时间线 / 缺文件 / 缺时长会跳过）。 */
  const addPickedSources = useCallback(() => {
    if (batchBusyRef.current) return
    const picked = sourcesRef.current.filter((s) => sourcePicked.has(s.id)).sort(compareSources)
    if (!picked.length) return
    const prev = docRef.current
    const track = prev ? firstVideoTrack(prev) : null
    if (!prev || !track) return
    const existing = new Set(
      track.clips.map((c) => c.source?.clip_id).filter((x): x is string => typeof x === 'string'),
    )
    let cursor = timelineEnd(track.clips)
    const newClips: EditClip[] = []
    let skippedExisting = 0
    let skippedMissing = 0
    let skippedNoDur = 0
    for (const s of picked) {
      if (s.exists === false) {
        skippedMissing += 1
        continue
      }
      const duration = Number(s.duration_sec)
      if (!(duration > 0)) {
        skippedNoDur += 1
        continue
      }
      if (existing.has(s.id)) {
        skippedExisting += 1
        continue
      }
      newClips.push(makeClip(s, cursor, duration))
      cursor += duration
      existing.add(s.id)
    }
    const skipParts = [
      skippedExisting ? `已在时间线 ${skippedExisting}` : '',
      skippedMissing ? `缺文件 ${skippedMissing}` : '',
      skippedNoDur ? `缺时长 ${skippedNoDur}` : '',
    ].filter(Boolean)
    if (!newClips.length) {
      toast('没有可加入时间线的素材', {
        tone: 'warn',
        detail: skipParts.length ? `跳过：${skipParts.join('、')}` : '请先勾选素材',
      })
      return
    }
    commit((d) => {
      const tr = firstVideoTrack(d)
      if (!tr) return null
      return replaceTrack(d, tr.id, {
        ...tr,
        clips: [...tr.clips, ...newClips].sort((a, b) => a.start - b.start),
      })
    })
    clearSourceSelection()
    setSelectedClipId(newClips[newClips.length - 1]?.id ?? null)
    toast(`已加入 ${newClips.length} 个片段到时间线末尾`, {
      tone: 'success',
      detail: skipParts.length ? `跳过：${skipParts.join('、')}` : '按 segment 顺序首尾相接',
    })
  }, [commit, clearSourceSelection, sourcePicked, toast])

  const onSourceDragStart = useCallback((e: ReactDragEvent<HTMLElement>, source: EditSource) => {
    e.dataTransfer.setData(SOURCE_DRAG_TYPE, source.id)
    e.dataTransfer.setData('text/plain', source.id)
    e.dataTransfer.effectAllowed = 'copy'
  }, [])

  const onLaneDragOver = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    const types = Array.from(e.dataTransfer.types)
    if (types.includes(SOURCE_DRAG_TYPE) || types.includes('text/plain')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }, [])

  const onLaneDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      e.preventDefault()
      const id = e.dataTransfer.getData(SOURCE_DRAG_TYPE) || e.dataTransfer.getData('text/plain')
      if (!id) return
      const source = sourcesRef.current.find((s) => s.id === id)
      if (!source) return
      const content = contentRef.current
      if (!content) return
      const rect = content.getBoundingClientRect()
      let t = Math.max(0, (e.clientX - rect.left) / Math.max(1, zoomRef.current))
      t = Math.min(t, Math.max(totalRef.current + 2, 15))
      if (snapRef.current) {
        const track = docRef.current ? firstVideoTrack(docRef.current) : null
        const nowClips = track?.clips ?? []
        const threshold = SNAP_PX / Math.max(1, zoomRef.current)
        const points = [0, playheadRef.current, ...nowClips.flatMap((c) => [c.start, c.start + c.duration])]
        t = snapPointValue(t, points, threshold)
      }
      addSourceAt(source, t)
    },
    [addSourceAt],
  )

  /* ------------------------------------------------------ 时间线交互 */
  const beginScrub = useCallback(
    (e: ReactPointerEvent<HTMLElement>, clearSelection = false) => {
      if (e.button !== 0) return
      e.preventDefault()
      if (clearSelection) setSelectedClipId(null)
      const el = e.currentTarget
      const content = contentRef.current
      if (!content) return
      const pointerId = e.pointerId
      try {
        el.setPointerCapture(pointerId)
      } catch {
        /* ignore */
      }
      const update = (clientX: number) => {
        const rect = content.getBoundingClientRect()
        seekTo(clamp((clientX - rect.left) / Math.max(1, zoomRef.current), 0, totalRef.current))
      }
      update(e.clientX)
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId === pointerId) update(ev.clientX)
      }
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        el.removeEventListener('pointermove', onMove)
        el.removeEventListener('pointerup', onUp)
        el.removeEventListener('pointercancel', onUp)
      }
      el.addEventListener('pointermove', onMove)
      el.addEventListener('pointerup', onUp)
      el.addEventListener('pointercancel', onUp)
    },
    [seekTo],
  )

  const handleRulerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => beginScrub(e),
    [beginScrub],
  )

  const handleLaneDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) beginScrub(e, true)
    },
    [beginScrub],
  )

  const startClipDrag = useCallback(
    (e: ReactPointerEvent<HTMLElement>, clip: EditClip, kind: DragState['kind']) => {
      if (e.button !== 0 || batchBusyRef.current) return
      e.preventDefault()
      e.stopPropagation()
      const prev = docRef.current
      if (!prev) return
      stopPlayback()
      setSelectedClipId(clip.id)
      const startX = e.clientX
      const pointerId = e.pointerId
      const drag: DragState = { kind, clipId: clip.id, startX, origClip: clip, origDoc: prev }
      setDraggingClipId(clip.id)
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const delta = (ev.clientX - startX) / Math.max(1, zoomRef.current)
        const next = applyDrag(docRef.current ?? prev, drag, delta, zoomRef.current, snapRef.current, playheadRef.current)
        if (!next) return
        docRef.current = next
        setDoc(next)
        revisionRef.current += 1
        dirtyRef.current = true
        if (!conflictRef.current) {
          setSaveState('dirty')
          scheduleSave()
        }
      }
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        setDraggingClipId(null)
        const current = docRef.current
        const movedClip = current ? firstVideoTrack(current)?.clips.find((c) => c.id === clip.id) : undefined
        if (
          movedClip &&
          (Math.abs(movedClip.start - clip.start) > 1e-4 ||
            Math.abs(movedClip.duration - clip.duration) > 1e-4 ||
            Math.abs(movedClip.in - clip.in) > 1e-4)
        ) {
          undoStack.current.push(prev)
          if (undoStack.current.length > 80) undoStack.current.shift()
          redoStack.current = []
          syncHistory()
          dirtyRef.current = true
          if (!conflictRef.current) {
            setSaveState('dirty')
            scheduleSave()
          }
        }
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    },
    [scheduleSave, stopPlayback, syncHistory],
  )

  const deleteSelected = useCallback(() => {
    if (batchBusyRef.current) return
    const id = selectedRef.current
    if (!id) return
    commit((prev) => {
      const track = firstVideoTrack(prev)
      if (!track) return null
      if (!track.clips.some((c) => c.id === id)) return null
      return replaceTrack(prev, track.id, { ...track, clips: track.clips.filter((c) => c.id !== id) })
    })
    setSelectedClipId(null)
  }, [commit])

  const splitAtPlayhead = useCallback(() => {
    if (batchBusyRef.current) return
    const t = playheadRef.current
    const prev = docRef.current
    const track = prev ? firstVideoTrack(prev) : null
    if (!prev || !track) return
    const selectedId = selectedRef.current
    const candidates = track.clips.filter((c) => t > c.start + 0.02 && t < c.start + c.duration - 0.02)
    const target = candidates.find((c) => c.id === selectedId) ?? candidates[0]
    if (!target) {
      toast('无法分割', { tone: 'warn', detail: '播放头需位于某个片段内部（距两端至少 0.05s）' })
      return
    }
    const leftDur = round3(t - target.start)
    if (leftDur < MIN_CLIP || target.duration - leftDur < MIN_CLIP) {
      toast('片段太短，无法分割', { tone: 'warn', detail: '分割后每段至少 0.1 秒' })
      return
    }
    const left: EditClip = { ...target, duration: leftDur }
    const right: EditClip = {
      ...target,
      id: newClipId(),
      start: round3(target.start + leftDur),
      in: round3(target.in + leftDur),
      duration: round3(target.duration - leftDur),
    }
    commit((d) => {
      const tr = firstVideoTrack(d)
      if (!tr) return null
      const nextClips = tr.clips.map((c) => (c.id === target.id ? left : c))
      const idx = nextClips.findIndex((c) => c.id === left.id)
      if (idx >= 0) nextClips.splice(idx + 1, 0, right)
      return replaceTrack(d, tr.id, { ...tr, clips: nextClips })
    })
    setSelectedClipId(right.id)
    toast('已在播放头处分割', { tone: 'success' })
  }, [commit, toast])

  /* ------------------------------------------------------ 批量操作（edit ops 原子提交） */
  const applyOpsResult = useCallback(
    (res: EditOpsResp, undoBase: EditDoc, label: string): boolean => {
      if (!res?.doc) {
        toast(`${label}返回格式异常（缺少 doc）`, { tone: 'danger' })
        return false
      }
      const next = normalizeDoc(res.doc, ep)
      undoStack.current.push(undoBase)
      if (undoStack.current.length > 80) undoStack.current.shift()
      redoStack.current = []
      docRef.current = next
      setDoc(next)
      if (typeof res.version === 'number') {
        versionRef.current = res.version
        setVersion(res.version)
      }
      revisionRef.current += 1
      dirtyRef.current = false
      setSaveState('saved')
      setLastSavedAt(Date.now())
      setSaveError(null)
      conflictRef.current = false
      setConflict(false)
      syncHistory()
      const valid = new Set(next.tracks.flatMap((t) => t.clips.map((c) => c.id)))
      setSelectedClipId((prev) => (prev && valid.has(prev) ? prev : null))
      return true
    },
    [ep, syncHistory, toast],
  )

  const runEditOps = useCallback(
    async (ops: Record<string, unknown>[], opts: { busyKey: string; label: string }): Promise<EditOpsResp | null> => {
      if (!pid || !docRef.current || batchBusyRef.current) return null
      if (conflictRef.current) {
        toast('版本冲突未解决', { tone: 'danger', detail: '请先重新加载时间线，再执行批量操作' })
        return null
      }
      const revBefore = revisionRef.current
      const epoch = saveEpochRef.current
      batchBusyRef.current = true
      setBatchBusy(opts.busyKey)
      try {
        // 先落盘本地未保存修改，再以最新 version 原子提交 ops（不覆盖本地编辑）。
        const saved = await doSaveRef.current()
        if (!saved) {
          toast('保存未完成，已取消批量操作', { tone: 'danger', detail: '请先处理保存失败/冲突' })
          return null
        }
        const undoBase = docRef.current
        if (!undoBase) return null
        const res = await editOps(pid, ep, ops, versionRef.current)
        if (revisionRef.current !== revBefore) {
          toast('批量操作期间时间线被修改', { tone: 'warn', detail: '已重新加载服务端最新文档' })
          await load()
          return null
        }
        if (!applyOpsResult(res, undoBase, opts.label)) return null
        return res
      } catch (e) {
        const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
        if (err.code === 'E_CONFLICT' || err.status === 409) {
          conflictRef.current = true
          setConflict(true)
          setSaveState('conflict')
          setSaveError(`${err.code}：${err.message}`)
          toast('版本冲突', { tone: 'danger', detail: '时间线已被其他端修改，请重新加载后再批量操作' })
        } else {
          toast(`${opts.label}失败`, {
            tone: 'danger',
            detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
          })
        }
        return null
      } finally {
        // 切项目/集（load 会递增 epoch 并重置批量锁）后，旧请求不得清掉新页面的锁。
        if (saveEpochRef.current === epoch) {
          batchBusyRef.current = false
          setBatchBusy(null)
        }
      }
    },
    [pid, ep, applyOpsResult, load, toast],
  )

  const batchDeleteClips = async () => {
    if (batchBusyRef.current || !clipSelectedIds.length || !mainTrack) return
    const picked = mainTrack.clips.filter((c) => clipSelected.has(c.id)).sort((a, b) => a.start - b.start)
    if (!picked.length) return
    if (!window.confirm(`删除选中的 ${picked.length} 个片段？删除后可用 Ctrl+Z 撤销。`)) return
    const ops = picked.map((c) => ({ op: 'delete_clip', track_id: mainTrack.id, clip_id: c.id }))
    const res = await runEditOps(ops, { busyKey: 'clips-delete', label: '批量删除片段' })
    if (res) {
      clearClipSelection()
      toast(`已删除 ${picked.length} 个片段`, { tone: 'success' })
    }
  }

  const batchSplitClips = async () => {
    if (batchBusyRef.current || !clipSelectedIds.length || !mainTrack) return
    const picked = mainTrack.clips.filter((c) => clipSelected.has(c.id)).sort((a, b) => a.start - b.start)
    if (!picked.length) return
    const eligible = picked.filter((c) => c.duration >= MIN_CLIP * 2)
    const tooShort = picked.length - eligible.length
    if (!eligible.length) {
      toast('没有可分割的片段', { tone: 'warn', detail: '所选片段都太短（每段至少 0.2 秒才能在中点分割）' })
      return
    }
    if (
      !window.confirm(
        `在各自中点分割 ${eligible.length} 个片段？${tooShort ? `（${tooShort} 个过短片段将跳过）` : ''}`,
      )
    ) {
      return
    }
    const ops = eligible.map((c) => ({
      op: 'split_clip',
      track_id: mainTrack.id,
      clip_id: c.id,
      at: round3(c.start + c.duration / 2),
    }))
    const res = await runEditOps(ops, { busyKey: 'clips-split', label: '批量分割片段' })
    if (res) {
      toast(`已分割 ${eligible.length} 个片段`, {
        tone: 'success',
        detail: tooShort ? `${tooShort} 个过短片段已跳过；每段在中点拆成两段` : '每段在中点拆成两段',
      })
    }
  }

  const batchDuplicateClips = async () => {
    if (batchBusyRef.current || !clipSelectedIds.length || !mainTrack) return
    const picked = mainTrack.clips.filter((c) => clipSelected.has(c.id)).sort((a, b) => a.start - b.start)
    if (!picked.length) return
    const ops = picked.map((c) => ({
      op: 'add_clip',
      track_id: mainTrack.id,
      source: {
        kind: 'clip',
        clip_id: c.source.clip_id,
        label: c.source.label,
        path: c.source.path,
        duration: c.source.duration,
      },
      in: c.in,
      duration: c.duration,
    }))
    const res = await runEditOps(ops, { busyKey: 'clips-copy', label: '批量复制片段' })
    if (res) {
      const created = res.created_ids ?? []
      if (created.length) setClipSelected(new Set(created))
      else clearClipSelection()
      toast(`已复制 ${picked.length} 个片段到时间线末尾`, {
        tone: 'success',
        detail: created.length ? '副本已自动选中，可继续拖动或批量删除' : undefined,
      })
    }
  }

  const batchAlignClips = useCallback(() => {
    if (batchBusyRef.current || clipSelectedIds.length < 2) return
    const prev = docRef.current
    const track = prev ? firstVideoTrack(prev) : null
    if (!prev || !track) return
    const picked = track.clips.filter((c) => clipSelected.has(c.id)).sort((a, b) => a.start - b.start)
    if (picked.length < 2) return
    const pickedSet = new Set(picked.map((c) => c.id))
    const others = track.clips.filter((c) => !pickedSet.has(c.id))
    let cursor = picked[0].start
    const moved: EditClip[] = picked.map((c) => {
      const next = { ...c, start: round3(cursor) }
      cursor = round3(cursor + c.duration)
      return next
    })
    const overlaps = moved.some((m) =>
      others.some((o) => m.start < o.start + o.duration - 1e-6 && m.start + m.duration > o.start + 1e-6),
    )
    if (overlaps) {
      toast('无法对齐：目标位置与未选中的片段重叠', {
        tone: 'warn',
        detail: '请先移开/删除挡住的片段，或只选连续片段',
      })
      return
    }
    commit((d) => {
      const tr = firstVideoTrack(d)
      if (!tr) return null
      return replaceTrack(d, tr.id, {
        ...tr,
        clips: [...others, ...moved].sort((a, b) => a.start - b.start),
      })
    })
    toast(`已对齐 ${moved.length} 个片段`, {
      tone: 'success',
      detail: `从 ${fmtTime(picked[0].start, 1)} 起首尾相接`,
    })
  }, [clipSelected, clipSelectedIds.length, commit, toast])

  /* ------------------------------------------------------ 导出 */
  const doRender = useCallback(async () => {
    if (!pid || renderBusy) return
    if (batchBusyRef.current) {
      toast('批量操作进行中，请稍候再导出', { tone: 'warn' })
      return
    }
    if (!(totalRef.current > 0)) {
      toast('时间线为空', { tone: 'warn', detail: '请先添加片段' })
      return
    }
    if (conflictRef.current) {
      toast('版本冲突未解决', { tone: 'danger', detail: '请先重新加载时间线再导出' })
      return
    }
    setRenderBusy(true)
    setRenderError(null)
    setRenderResult(null)
    try {
      const saved = await doSaveRef.current()
      if (!saved) {
        toast('保存未完成，已取消导出', { tone: 'danger', detail: '请先处理保存失败/冲突，再导出' })
        return
      }
      const res = await renderEdit(pid, ep, { subtitles: true, cards: true, rate_1_25: true })
      setRenderResult(res)
      const count = res?.files?.length ?? 0
      toast('导出完成', {
        tone: 'success',
        detail: count ? `已生成 ${count} 个文件（1x / 1.25x）` : '后端未返回 files，请查看导出面板',
      })
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setRenderError(err)
      toast('导出失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setRenderBusy(false)
    }
  }, [ep, pid, renderBusy, toast])

  useEffect(() => {
    if (!renderBusy) {
      setRenderElapsed(0)
      return
    }
    const started = Date.now()
    const timer = window.setInterval(() => {
      setRenderElapsed(Math.floor((Date.now() - started) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [renderBusy])

  /* ------------------------------------------------------ 快捷键 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
      }
      if (batchBusyRef.current) return
      const key = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && key === 's') {
        e.preventDefault()
        void doSaveRef.current()
        return
      }
      if (key === ' ') {
        // 焦点在按钮/链接上时保留原生的空格激活行为，避免键盘用户无法操作控件。
        if (target && (target.tagName === 'BUTTON' || target.tagName === 'A')) return
        e.preventDefault()
        togglePlay()
        return
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedRef.current) {
          e.preventDefault()
          deleteSelected()
        }
        return
      }
      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault()
        redo()
        return
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && key === 's') {
        e.preventDefault()
        splitAtPlayhead()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [deleteSelected, redo, splitAtPlayhead, togglePlay, undo])

  /* ------------------------------------------------------ 卸载清理 */
  useEffect(() => {
    if (saveState === 'saved' || saveState === 'idle') return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [saveState])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current)
      if (dirtyRef.current && !conflictRef.current) void doSaveRef.current()
      playingRef.current = false
      videoRef.current?.pause()
    }
  }, [])

  /* ------------------------------------------------------ 渲染 */
  return (
    <div className="page edit-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <Icon name="scissors" size={22} /> 视频剪辑台
            <span className="page-title__badges">
              <Badge tone="info" size="sm">
                第 {ep} 集
              </Badge>
              {version != null ? (
                <Badge tone="neutral" size="sm">
                  文档 v{version}
                </Badge>
              ) : null}
            </span>
          </h1>
          <div className="page-sub">单主视频轨剪辑 · 字幕/卡片只读叠加预览 · 导出 1x / 1.25x 成片</div>
        </div>
        <div className="page-head__actions">
          <Badge tone={save.tone} dot title={save.label}>
            {save.label}
          </Badge>
          <IconButton
            icon="save"
            label="立即保存"
            onClick={() => void retrySave()}
            disabled={saveState !== 'dirty' && saveState !== 'error'}
          />
          <IconButton icon="refresh" label="重新加载" onClick={handleReload} disabled={loading || batchBusy !== null} />
          <Button
            variant="secondary"
            icon="sparkles"
            onClick={generateFromSelected}
            disabled={!doc || selectedCount === 0 || loading || batchBusy !== null}
            title={selectedCount === 0 ? '素材库里还没有已选片段' : '把已选片段按 segment 顺序加入时间线'}
          >
            从已选生成
          </Button>
          <Button
            variant="primary"
            icon="clapper"
            onClick={() => void doRender()}
            loading={renderBusy}
            disabled={!canExport}
            title={
              totalDuration <= 0
                ? '时间线为空'
                : conflict
                  ? '版本冲突，请先重新加载'
                  : '调用 /edit/render 同步渲染'
            }
          >
            导出成片
          </Button>
        </div>
      </div>

      {conflict ? (
        <InlineNote tone="danger" className="edit-banner">
          <div className="edit-banner__row">
            <span>
              版本冲突：{saveError ?? '文档已被其他端修改'}。自动保存已暂停；重新加载会丢弃本地未保存修改。
            </span>
            <Button size="sm" variant="secondary" icon="refresh" onClick={() => void load()}>
              重新加载
            </Button>
          </div>
        </InlineNote>
      ) : null}

      {saveState === 'error' && saveError ? (
        <InlineNote tone="warn" className="edit-banner">
          <div className="edit-banner__row">
            <span>自动保存失败：{saveError}</span>
            <Button size="sm" variant="secondary" icon="refresh" onClick={() => void retrySave()}>
              重试保存
            </Button>
          </div>
        </InlineNote>
      ) : null}

      {loadError ? (
        <ErrorCard
          error={loadError}
          title={
            loadError.code === 'E_DEMO'
              ? '演示项目不支持剪辑台'
              : isMissingEndpoint(loadError) && loadError.code !== 'E_NOT_FOUND'
                ? '剪辑台接口未就绪'
                : '剪辑台加载失败'
          }
          onRetry={loadError.code === 'E_DEMO' ? undefined : () => void load()}
          retryLabel="重新加载"
          actions={
            loadError.code === 'E_DEMO' ? (
              <Button size="sm" variant="secondary" icon="folder" onClick={() => navigate('/')}>
                返回项目列表
              </Button>
            ) : undefined
          }
        />
      ) : loading && !doc ? (
        <div className="edit-card edit-loading">
          <Spinner size={18} />
          <span>加载剪辑台…</span>
        </div>
      ) : doc ? (
        <div className="edit-layout">
          <SourceLibrary
            pid={pid}
            sources={sources}
            loading={sourcesLoading}
            error={sourcesError}
            selectedCount={selectedCount}
            pickedIds={sourcePicked}
            allPicked={allSourcesPicked}
            somePicked={someSourcesPicked}
            batchBusy={batchBusy !== null}
            onAdd={addSourceAt}
            onTogglePick={toggleSource}
            onSelectAllPicked={selectAllSources}
            onClearPicked={clearSourceSelection}
            onAddPicked={addPickedSources}
            onDragStart={onSourceDragStart}
            onRetry={retrySources}
          />

          <div className="edit-main">
            {/* ---------------------------------------------------- 预览 */}
            <section className="edit-card edit-preview" aria-label="预览">
              <div className="edit-preview__head">
                <div className="edit-preview__title">
                  <h2 className="edit-section-title">
                    <Icon name="play" size={15} /> 预览
                  </h2>
                  <span className="edit-preview__clip">
                    {activeClip
                      ? activeClip.source.label || activeClip.source.clip_id || '片段'
                      : totalDuration > 0
                        ? '空隙（黑场）'
                        : '时间线为空'}
                  </span>
                </div>
                <div className="edit-preview__time">
                  {fmtTime(playhead, 1)} <span className="edit-preview__sep">/</span> {fmtTime(totalDuration, 1)}
                </div>
              </div>

              <div className="edit-preview__viewport" ref={viewportRef}>
                <div className="edit-preview__frame" style={frame ? { width: frame.w, height: frame.h } : undefined}>
                  <video
                    ref={videoRef}
                    className="edit-preview__video"
                    style={{ opacity: activeClip && activeUrl ? 1 : 0 }}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={handleLoadedMetadata}
                    onError={handleVideoError}
                  />

                  {frame && activeCards.length ? (
                    <div className="edit-preview__cards" aria-hidden="true">
                      {activeCards.map((card) => {
                        const canvas = cardsDoc?.canvas
                        const canvasW = num(Array.isArray(canvas) ? canvas[0] : undefined, 1088)
                        const canvasH = num(Array.isArray(canvas) ? canvas[1] : undefined, 1920)
                        const sx = canvasW > 0 ? frame.w / canvasW : 1
                        const sy = canvasH > 0 ? frame.h / canvasH : 1
                        // 后端卡片 PNG 的字体/内边距/圆角按 min(sx, sy) 等比缩放。
                        const scale = Math.min(sx, sy)
                        const anchorX = num(card.anchor?.x, 0)
                        const anchorY = num(card.anchor?.y, 0)
                        const sizeW = num(Array.isArray(card.size) ? card.size[0] : undefined, 360)
                        const sizeH = num(Array.isArray(card.size) ? card.size[1] : undefined, 140)
                        const st = card.style ?? {}
                        let fadeIn = num(card.fade?.in, 0.25)
                        let fadeOut = num(card.fade?.out, 0.3)
                        const cardDuration = card.end - card.start
                        if (fadeIn + fadeOut > cardDuration && fadeIn + fadeOut > 0) {
                          const k = cardDuration / (fadeIn + fadeOut)
                          fadeIn *= k
                          fadeOut *= k
                        }
                        let opacity = 1
                        if (fadeIn > 0 && playhead < card.start + fadeIn) {
                          opacity = Math.min(opacity, (playhead - card.start) / fadeIn)
                        }
                        if (fadeOut > 0 && playhead > card.end - fadeOut) {
                          opacity = Math.min(opacity, (card.end - playhead) / fadeOut)
                        }
                        opacity = clamp(opacity, 0, 1)
                        return (
                          <div
                            key={card.id}
                            className="edit-overlay-card"
                            style={{
                              left: anchorX * sx,
                              top: anchorY * sy,
                              width: sizeW * sx,
                              height: sizeH * sy,
                              opacity,
                              color: st.color ?? '#FFFFFF',
                              background: st.background ?? 'rgba(0,0,0,0.55)',
                              borderRadius: num(st.border_radius, 18) * scale,
                              padding: num(st.padding, 18) * scale,
                              fontFamily: st.font ?? undefined,
                              fontSize: Math.max(9, num(st.font_size, 36) * scale),
                              textAlign: st.align === 'center' ? 'center' : st.align === 'right' ? 'right' : 'left',
                              lineHeight: 1.28,
                            }}
                          >
                            {card.title ? (
                              <div
                                style={
                                  card.text
                                    ? { marginBottom: Math.max(2, num(st.font_size, 36) * scale * 0.35) }
                                    : undefined
                                }
                              >
                                {card.title}
                              </div>
                            ) : null}
                            {card.text ? <div>{card.text}</div> : null}
                          </div>
                        )
                      })}
                    </div>
                  ) : null}

                  {frame && activeCues.length ? (
                    <div
                      className="edit-preview__subtitles"
                      aria-hidden="true"
                      style={{
                        justifyContent:
                          subPosition === 'top' ? 'flex-start' : subPosition === 'middle' ? 'center' : 'flex-end',
                        alignItems:
                          subAlign === 'left' ? 'flex-start' : subAlign === 'right' ? 'flex-end' : 'center',
                        paddingTop: subPosition === 'top' ? subMargin : 0,
                        paddingBottom: subPosition === 'bottom' ? subMargin : 0,
                      }}
                    >
                      {activeCues.map((cue, i) => (
                        <div
                          key={cue.id ?? `${cue.start}-${i}`}
                          className="edit-subtitle"
                          style={{
                            color: subStyle?.color ?? '#FFFFFF',
                            fontFamily: subFontFamily,
                            fontSize: subFontSize,
                            textAlign: subAlign,
                            textShadow: subShadow,
                            paddingLeft: frame.w * 0.045,
                            paddingRight: frame.w * 0.045,
                          }}
                        >
                          {cue.text}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {!activeClip || !activeUrl ? (
                    <div className="edit-preview__msg">
                      {totalDuration <= 0 ? '时间线为空' : !activeClip ? '空隙（黑场）' : '源文件不可用'}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="edit-preview__controls">
                <Button size="sm" variant="ghost" onClick={() => seekTo(0)} title="跳到开头">
                  开头
                </Button>
                <Button size="sm" variant="ghost" onClick={() => seekTo(playheadRef.current - 1)} title="后退 1 秒">
                  −1s
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={playing ? 'pause' : 'play'}
                  onClick={togglePlay}
                  disabled={totalDuration <= 0}
                >
                  {playing ? '暂停' : '播放'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => seekTo(playheadRef.current + 1)} title="前进 1 秒">
                  +1s
                </Button>
                <input
                  className="edit-preview__scrub"
                  type="range"
                  min={0}
                  max={Math.max(totalDuration, 0.01)}
                  step={0.01}
                  value={Math.min(playhead, Math.max(totalDuration, 0.01))}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  aria-label="预览进度"
                  disabled={totalDuration <= 0}
                />
              </div>

              <div className="edit-preview__foot">
                <span>
                  <Icon name="fileText" size={13} /> 字幕 {subtitleCount} 条 · 卡片 {cardCount} 个（只读叠加预览）
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="arrowRight"
                  onClick={() =>
                    navigate(`/p/${encodeURIComponent(pid)}/subtitles${ep > 1 ? `?ep=${ep}` : ''}`)
                  }
                >
                  打开字幕台
                </Button>
              </div>

              {overlayNote ? (
                <InlineNote tone="warn">
                  <div className="edit-banner__row">
                    <span>{overlayNote}</span>
                    <Button size="sm" variant="secondary" icon="refresh" onClick={() => void loadOverlays()}>
                      重试
                    </Button>
                  </div>
                </InlineNote>
              ) : null}
              {videoError ? <InlineNote tone="danger">{videoError}</InlineNote> : null}
            </section>

            {/* ---------------------------------------------------- 时间线 */}
            <section className="edit-card edit-timeline" aria-label="时间线">
              <div className="edit-timeline__head">
                <div className="edit-timeline__title">
                  <h2 className="edit-section-title">
                    <Icon name="film" size={15} /> 时间线
                  </h2>
                  <span className="edit-timeline__meta">
                    {clips.length} 段 · {fmtSecs(totalDuration)} ·{' '}
                    {selectedClip ? `已选 ${selectedClip.source.label ?? selectedClip.id}` : '未选中片段'}
                    {clipSelectedIds.length ? ` · 已勾选 ${clipSelectedIds.length} 段` : ''}
                  </span>
                </div>
                <div className="edit-timeline__toolbar">
                  <Button size="sm" variant="ghost" icon="undo" onClick={undo} disabled={undoCount === 0 || batchBusy !== null} title="撤销 (Ctrl+Z)">
                    撤销
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="rotate"
                    onClick={redo}
                    disabled={redoCount === 0 || batchBusy !== null}
                    title="重做 (Ctrl+Shift+Z / Ctrl+Y)"
                  >
                    重做
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="scissors"
                    onClick={splitAtPlayhead}
                    disabled={!clipAtPlayhead || batchBusy !== null}
                    title="在播放头处分割片段 (S)"
                  >
                    分割
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="trash"
                    onClick={deleteSelected}
                    disabled={!selectedClip || batchBusy !== null}
                    title="删除选中片段 (Delete)"
                  >
                    删除
                  </Button>
                  <Checkbox
                    checked={allClipsSelected}
                    indeterminate={someClipsSelected && !allClipsSelected}
                    onChange={(checked) => (checked ? selectAllClips() : clearClipSelection())}
                    label={`全选片段${clips.length ? `（${clips.length}）` : ''}`}
                    ariaLabel="全选时间线片段"
                    disabled={clips.length === 0 || batchBusy !== null}
                  />
                  <Checkbox checked={snap} onChange={setSnap} label="吸附" ariaLabel="吸附" />
                  <div className="edit-zoom">
                    <button
                      type="button"
                      className="edit-zoom__btn"
                      onClick={() => setZoomValue(zoom - 10)}
                      aria-label="缩小时间线"
                      title="缩小"
                    >
                      −
                    </button>
                    <input
                      className="edit-zoom__slider"
                      type="range"
                      min={20}
                      max={240}
                      step={10}
                      value={zoom}
                      onChange={(e) => setZoomValue(Number(e.target.value))}
                      aria-label="时间线缩放"
                    />
                    <button
                      type="button"
                      className="edit-zoom__btn"
                      onClick={() => setZoomValue(zoom + 10)}
                      aria-label="放大时间线"
                      title="放大"
                    >
                      +
                    </button>
                    <span className="edit-zoom__label">{zoom} px/s</span>
                    <button type="button" className="edit-zoom__fit" onClick={fitZoom} title="缩放到适应宽度">
                      适配
                    </button>
                  </div>
                </div>
              </div>

              {clipSelectedIds.length > 0 ? (
                <BatchBar
                  count={clipSelectedIds.length}
                  total={clips.length}
                  label="个片段"
                  names={
                    clips
                      .filter((c) => clipSelected.has(c.id))
                      .slice(0, 6)
                      .map((c) => c.source.label || c.source.clip_id || c.id.slice(0, 8))
                      .join('、') + (clipSelectedIds.length > 6 ? ` 等 ${clipSelectedIds.length} 段` : '')
                  }
                  actions={[
                    {
                      key: 'delete',
                      label: '批量删除',
                      icon: 'trash',
                      variant: 'danger',
                      onClick: batchDeleteClips,
                      loading: batchBusy === 'clips-delete',
                      disabled: batchBusy !== null,
                    },
                    {
                      key: 'split',
                      label: '中点分割',
                      icon: 'scissors',
                      onClick: batchSplitClips,
                      loading: batchBusy === 'clips-split',
                      disabled: batchBusy !== null,
                      title: '在各自中点把选中片段一分为二（过短片段跳过）',
                    },
                    {
                      key: 'copy',
                      label: '复制到末尾',
                      icon: 'copy',
                      onClick: batchDuplicateClips,
                      loading: batchBusy === 'clips-copy',
                      disabled: batchBusy !== null,
                      title: '为每个选中片段新建副本并追加到时间线末尾',
                    },
                    {
                      key: 'align',
                      label: '首尾对齐',
                      icon: 'list',
                      onClick: batchAlignClips,
                      disabled: batchBusy !== null || clipSelectedIds.length < 2,
                      title: '从最早选中片段开始，把选中片段首尾相接（与未选中片段重叠时拒绝）',
                    },
                  ]}
                  onClear={clearClipSelection}
                  onSelectAll={selectAllClips}
                  allSelected={allClipsSelected}
                  someSelected={someClipsSelected}
                  sticky={false}
                  hint="批量删除 / 中点分割 / 复制到末尾通过剪辑 ops 接口原子提交（先保存未落盘修改，可 Ctrl+Z 撤销）；首尾对齐在本地校验重叠后提交。"
                />
              ) : null}

              <div className="edit-timeline__viewport" onDragOver={onLaneDragOver} onDrop={onLaneDrop}>
                <div
                  className="edit-timeline__scroll"
                  ref={scrollElRef}
                  onScroll={(e) => {
                    scrollLeftRef.current = e.currentTarget.scrollLeft
                  }}
                >
                  <div className="edit-timeline__content" ref={contentRef} style={{ width: contentWidth }}>
                    <TimelineRuler duration={contentDuration} zoom={zoom} onPointerDown={handleRulerDown} />

                    <div className="edit-lane edit-lane--video">
                      <div className="edit-lane__head">
                        <span className="edit-lane__name">{mainTrack?.name || '主视频'}</span>
                        <span className="edit-lane__sub">
                          {mainTrack?.id ?? 'v1'} · {clips.length} 段
                        </span>
                      </div>
                      <div className="edit-lane__body edit-lane__body--video" onPointerDown={handleLaneDown}>
                        {clips.map((clip) => {
                          const selected = clip.id === selectedClipId
                          const dragging = clip.id === draggingClipId
                          const active = playing && clip.id === activeClip?.id
                          const label = clip.source.label || clip.source.clip_id || '片段'
                          const clipW = Math.max(clip.duration * zoom, 6)
                          const picked = clipSelected.has(clip.id)
                          return (
                            <div
                              key={clip.id}
                              className={cls(
                                'edit-clip',
                                selected && 'is-selected',
                                dragging && 'is-dragging',
                                active && 'is-playing',
                              )}
                              style={{
                                left: clip.start * zoom,
                                width: clipW,
                                paddingLeft: clipW >= 44 ? 26 : 8,
                                ...(picked ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent-border)' } : null),
                              }}
                              onPointerDown={(e) => startClipDrag(e, clip, 'move')}
                              onDoubleClick={() => {
                                setSelectedClipId(clip.id)
                                seekTo(clip.start)
                              }}
                              title={`${label} · 时间线 ${fmtTime(clip.start, 1)} 起 · 时长 ${fmtSecs(
                                clip.duration,
                              )} · 源内 ${fmtSecs(clip.in)} 起\n拖动移动 / 拖左右手柄裁剪 / 双击跳到起点；勾选可批量操作`}
                            >
                              <span
                                className="edit-clip__pick"
                                style={{
                                  position: 'absolute',
                                  left: clipW >= 44 ? 5 : 2,
                                  top: clipW >= 44 ? '50%' : 2,
                                  transform: clipW >= 44 ? 'translateY(-50%)' : undefined,
                                  zIndex: 6,
                                }}
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                              >
                                <Checkbox
                                  checked={picked}
                                  onChange={(checked) => toggleClip(clip.id, checked)}
                                  ariaLabel={`勾选片段 ${label}`}
                                />
                              </span>
                              <span
                                className="edit-clip__handle edit-clip__handle--l"
                                onPointerDown={(e) => {
                                  e.stopPropagation()
                                  startClipDrag(e, clip, 'trim-left')
                                }}
                                title="拖动裁剪入点"
                              />
                              <span className="edit-clip__label">{label}</span>
                              <span className="edit-clip__meta">{fmtSecs(clip.duration)}</span>
                              <span
                                className="edit-clip__handle edit-clip__handle--r"
                                onPointerDown={(e) => {
                                  e.stopPropagation()
                                  startClipDrag(e, clip, 'trim-right')
                                }}
                                title="拖动裁剪出点"
                              />
                            </div>
                          )
                        })}
                        {clips.length === 0 ? (
                          <span className="edit-lane__hint">把素材拖到这里，或点击素材追加到末尾</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="edit-lane edit-lane--sub">
                      <div className="edit-lane__head">
                        <span className="edit-lane__name">字幕</span>
                        <span className="edit-lane__sub">只读预览 · {subtitleCount} 条</span>
                      </div>
                      <div className="edit-lane__body edit-lane__body--strip">
                        {subtitlesDoc ? (
                          subtitlesDoc.cues.length ? (
                            subtitlesDoc.cues.map((cue, i) => (
                              <button
                                key={cue.id ?? `${cue.start}-${i}`}
                                type="button"
                                className="edit-strip edit-strip--sub"
                                style={{
                                  left: cue.start * zoom,
                                  width: Math.max((cue.end - cue.start) * zoom, 4),
                                }}
                                onClick={() => seekTo(cue.start)}
                                onPointerDown={(e) => e.stopPropagation()}
                                title={`${fmtTime(cue.start, 1)} - ${fmtTime(cue.end, 1)} · ${cue.text}`}
                              >
                                {cue.text}
                              </button>
                            ))
                          ) : (
                            <span className="edit-lane__hint">暂无字幕</span>
                          )
                        ) : (
                          <span className="edit-lane__hint">字幕文档未加载</span>
                        )}
                      </div>
                    </div>

                    <div className="edit-lane edit-lane--card">
                      <div className="edit-lane__head">
                        <span className="edit-lane__name">悬浮卡片</span>
                        <span className="edit-lane__sub">只读预览 · {cardCount} 个</span>
                      </div>
                      <div className="edit-lane__body edit-lane__body--strip">
                        {cardsDoc ? (
                          (cardsDoc.cards ?? []).length ? (
                            (cardsDoc.cards ?? []).map((card) => (
                              <button
                                key={card.id}
                                type="button"
                                className="edit-strip edit-strip--card"
                                style={{
                                  left: card.start * zoom,
                                  width: Math.max((card.end - card.start) * zoom, 4),
                                }}
                                onClick={() => seekTo(card.start)}
                                onPointerDown={(e) => e.stopPropagation()}
                                title={`${card.title || card.text || card.id} · ${fmtTime(card.start, 1)} - ${fmtTime(
                                  card.end,
                                  1,
                                )}`}
                              >
                                {card.title || card.text || card.id}
                              </button>
                            ))
                          ) : (
                            <span className="edit-lane__hint">暂无卡片</span>
                          )
                        ) : (
                          <span className="edit-lane__hint">卡片文档未加载</span>
                        )}
                      </div>
                    </div>

                    <div className="edit-playhead" style={{ left: playhead * zoom }} aria-hidden="true" />
                  </div>
                </div>

                {clips.length === 0 ? (
                  <div className="edit-timeline__empty">
                    <EmptyState
                      compact
                      icon="film"
                      title="时间线为空"
                      description={
                        selectedCount > 0
                          ? `素材库有 ${selectedCount} 个已选片段，可一键按 segment 顺序生成时间线。`
                          : '还没有已选片段。请先到「视频与时间线」为段选择片段版本，或从左侧素材库点击/拖入。'
                      }
                      action={
                        <Button
                          variant="primary"
                          icon="sparkles"
                          onClick={generateFromSelected}
                          disabled={selectedCount === 0}
                        >
                          从已选片段生成时间线
                        </Button>
                      }
                      secondary={
                        selectedCount === 0 ? (
                          <Button
                            variant="secondary"
                            icon="video"
                            onClick={() =>
                              navigate(`/p/${encodeURIComponent(pid)}/video${ep > 1 ? `?ep=${ep}` : ''}`)
                            }
                          >
                            去选择片段
                          </Button>
                        ) : undefined
                      }
                    />
                  </div>
                ) : null}
              </div>

              <div className="edit-timeline__foot">
                <span>
                  <Icon name="info" size={13} /> 拖拽片段移动、拖左右手柄裁剪；勾选片段可批量删除 / 中点分割 / 复制到末尾 / 首尾对齐；点击/拖动刻度尺定位播放头；快捷键：空格播放、S
                  分割、Delete 删除、Ctrl+Z 撤销。
                </span>
              </div>
            </section>

            {/* ---------------------------------------------------- 导出结果 */}
            {renderBusy || renderResult || renderError ? (
              <section className="edit-card edit-export" aria-label="导出结果">
                <div className="edit-export__head">
                  <h2 className="edit-section-title">
                    <Icon name="clapper" size={15} /> 导出
                  </h2>
                  {renderBusy ? (
                    <span className="edit-export__status">
                      <Spinner size={14} /> 正在渲染…已用 {renderElapsed}s
                    </span>
                  ) : null}
                </div>

                {renderBusy ? (
                  <InlineNote tone="info">
                    同步渲染：先 1:1 烧字幕 + 叠卡片，再 1.25× 转码；大项目可能需要数分钟，请勿关闭页面。超时上限 30
                    分钟。
                  </InlineNote>
                ) : null}

                {renderError ? (
                  <ErrorCard compact error={renderError} title="导出失败" onRetry={() => void doRender()} retryLabel="重新导出" />
                ) : null}

                {renderResult ? (
                  <>
                    <div className="edit-export__summary">
                      <Badge tone={renderResult.files && renderResult.files.length ? 'success' : 'warn'}>
                        {renderResult.files?.length ? `已生成 ${renderResult.files.length} 个文件` : '未返回文件'}
                      </Badge>
                      {renderResult.duration_sec != null ? (
                        <span>成片时长 {fmtSecs(renderResult.duration_sec)}</span>
                      ) : null}
                      {renderResult.subtitles ? (
                        <Badge tone={renderResult.subtitles.burned ? 'success' : 'warn'} size="sm">
                          字幕 {renderResult.subtitles.burned ? '已烧录' : '未烧录'}
                          {renderResult.subtitles.cues != null ? ` · ${renderResult.subtitles.cues} 条` : ''}
                        </Badge>
                      ) : null}
                      {renderResult.cards ? (
                        <Badge tone={renderResult.cards.burned ? 'success' : 'warn'} size="sm">
                          卡片 {renderResult.cards.burned ? '已叠加' : '未叠加'}
                          {renderResult.cards.count != null ? ` · ${renderResult.cards.count} 个` : ''}
                        </Badge>
                      ) : null}
                    </div>

                    {(renderResult.files ?? []).length ? (
                      <ul className="edit-export__files">
                        {(renderResult.files ?? []).map((file, i) => {
                          const url = renderFileUrl(file, pid)
                          return (
                            <li key={`${file.tier}-${i}`} className="edit-export__file">
                              <div className="edit-export__filemain">
                                <Badge tone={file.tier === '1x' ? 'info' : 'violet'} size="sm">
                                  {file.tier}
                                </Badge>
                                <span className="edit-export__filename">
                                  {baseName(file.rel_path || file.path) || `edit_${file.tier}.mp4`}
                                </span>
                                {file.duration_sec != null ? (
                                  <span className="edit-export__filesize">{fmtSecs(file.duration_sec)}</span>
                                ) : null}
                                {file.size_bytes != null ? (
                                  <span className="edit-export__filesize">{formatBytes(file.size_bytes)}</span>
                                ) : null}
                              </div>
                              {url ? (
                                <a
                                  className="btn btn--secondary btn--sm"
                                  href={url}
                                  download
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  <Icon name="download" size={14} />
                                  <span className="btn__label">下载 {file.tier}</span>
                                </a>
                              ) : (
                                <span className="edit-export__missing">文件地址缺失</span>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                    ) : (
                      <InlineNote tone="warn">
                        后端返回成功但没有 files，无法提供下载链接；请检查后端渲染日志与 report。
                      </InlineNote>
                    )}

                    {renderResult.warnings?.length ? (
                      <InlineNote tone="warn">
                        <ul className="edit-export__warnings">
                          {renderResult.warnings.map((w, i) => (
                            <li key={i}>{w}</li>
                          ))}
                        </ul>
                      </InlineNote>
                    ) : null}
                    {renderResult.report_path ? (
                      <div className="edit-export__report">
                        报告：<code>{renderResult.report_path}</code>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </section>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
