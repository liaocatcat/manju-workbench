import { apiRequest } from './client'

/**
 * 视频剪辑台 API（契约见 docs/创作工作台-设计.md §2）。
 * 后端未就绪时这里会如实抛 ApiError，页面不伪造成功。
 */

export interface EditClipSource {
  kind: string
  clip_id?: string
  label?: string
  path?: string
  duration: number
  [k: string]: unknown
}

export interface EditClip {
  id: string
  source: EditClipSource
  /** 时间线绝对起点（秒） */
  start: number
  /** 源内偏移（秒） */
  in: number
  /** 时间线/源时长（秒） */
  duration: number
  [k: string]: unknown
}

export interface EditTrack {
  id: string
  kind: string
  name?: string
  locked?: boolean
  hidden?: boolean
  clips: EditClip[]
  [k: string]: unknown
}

export interface EditView {
  zoom?: number
  scroll?: number
  [k: string]: unknown
}

export interface EditDoc {
  schema_version?: number
  ep?: number
  tracks: EditTrack[]
  view?: EditView
  [k: string]: unknown
}

export interface EditGetResp {
  doc: EditDoc
  version: number
}

export interface EditSaveResp {
  doc?: EditDoc
  version: number
}

export interface EditSource {
  id: string
  segment_id?: string
  segment_code?: string
  segment_title?: string
  version?: number
  video_path?: string
  rel_path?: string
  url?: string
  duration_sec?: number | null
  width?: number | null
  height?: number | null
  selected?: boolean
  created_at?: string
  /** 后端探测源文件是否仍在项目目录内 */
  exists?: boolean
  [k: string]: unknown
}

export interface EditSourcesResp {
  items: EditSource[]
  total?: number
}

export interface EditRenderFile {
  tier: '1x' | '1.25x' | string
  path?: string
  rel_path?: string
  url?: string
  duration_sec?: number
  width?: number
  height?: number
  size_bytes?: number
  [k: string]: unknown
}

export interface EditRenderResp {
  files?: EditRenderFile[]
  duration_sec?: number
  subtitles?: { cues?: number; burned?: boolean; srt_path?: string; [k: string]: unknown }
  cards?: { count?: number; burned?: boolean; [k: string]: unknown }
  report_path?: string
  warnings?: string[]
  [k: string]: unknown
}

export interface EditRenderOptions {
  subtitles?: boolean
  cards?: boolean
  rate_1_25?: boolean
}

/* ----------------------------------------------- 只读叠加预览（字幕 / 卡片） */

export interface SubtitleCue {
  id?: string
  start: number
  end: number
  text: string
  speaker?: string
  [k: string]: unknown
}

export interface SubtitleStyle {
  font?: string
  font_size?: number
  color?: string
  outline?: number
  outline_color?: string
  position?: string
  margin_v?: number
  alignment?: number
  [k: string]: unknown
}

export interface SubtitleDoc {
  schema_version?: number
  ep?: number
  cues: SubtitleCue[]
  style?: SubtitleStyle
  [k: string]: unknown
}

export interface CardFade {
  in?: number
  out?: number
  [k: string]: unknown
}

export interface CardStyle {
  font?: string
  font_size?: number
  color?: string
  background?: string
  border_radius?: number
  padding?: number
  align?: string
  [k: string]: unknown
}

export interface CardItem {
  id: string
  kind?: string
  title?: string
  text?: string
  start: number
  end: number
  anchor?: { x: number; y: number; [k: string]: unknown }
  size?: [number, number] | number[]
  style?: CardStyle
  fade?: CardFade
  visible?: boolean
  [k: string]: unknown
}

export interface CardsDoc {
  schema_version?: number
  ep?: number
  canvas?: [number, number] | number[]
  pad?: number
  cards?: CardItem[]
  [k: string]: unknown
}

/* ------------------------------------------------------------------- 接口 */

function epQuery(ep: number): { ep: number } {
  return { ep: ep > 0 ? ep : 1 }
}

export function getEdit(pid: string, ep = 1): Promise<EditGetResp> {
  return apiRequest<EditGetResp>(`/projects/${encodeURIComponent(pid)}/edit`, {
    query: epQuery(ep),
    timeoutMs: 12000,
  })
}

export async function getEditSources(pid: string, ep = 1): Promise<EditSourcesResp> {
  const data = await apiRequest<EditSourcesResp | EditSource[]>(`/projects/${encodeURIComponent(pid)}/edit/sources`, {
    query: epQuery(ep),
    timeoutMs: 12000,
  })
  if (Array.isArray(data)) return { items: data, total: data.length }
  return { items: Array.isArray(data?.items) ? data.items : [], total: data?.total }
}

export function saveEdit(pid: string, ep: number, doc: EditDoc, baseVersion?: number | null): Promise<EditSaveResp> {
  const body: Record<string, unknown> = { ep: ep > 0 ? ep : 1, doc }
  if (baseVersion != null && Number.isFinite(baseVersion)) body.base_version = baseVersion
  return apiRequest<EditSaveResp>(`/projects/${encodeURIComponent(pid)}/edit`, {
    method: 'PUT',
    body,
    timeoutMs: 20000,
  })
}

export interface EditOpsResp {
  doc?: EditDoc
  version?: number
  created_ids?: string[]
  [k: string]: unknown
}

export function editOps(
  pid: string,
  ep: number,
  ops: Record<string, unknown>[],
  baseVersion?: number | null,
): Promise<EditOpsResp> {
  const body: Record<string, unknown> = { ep: ep > 0 ? ep : 1, ops }
  if (baseVersion != null && Number.isFinite(baseVersion)) body.base_version = baseVersion
  return apiRequest<EditOpsResp>(`/projects/${encodeURIComponent(pid)}/edit/ops`, {
    method: 'POST',
    body,
    timeoutMs: 20000,
  })
}

/** 同步渲染：可能十几分钟，前端超时设 30 分钟。 */
export function renderEdit(pid: string, ep: number, opts: EditRenderOptions = {}): Promise<EditRenderResp> {
  return apiRequest<EditRenderResp>(`/projects/${encodeURIComponent(pid)}/edit/render`, {
    method: 'POST',
    body: {
      ep: ep > 0 ? ep : 1,
      subtitles: opts.subtitles ?? true,
      cards: opts.cards ?? true,
      rate_1_25: opts.rate_1_25 ?? true,
    },
    timeoutMs: 1800000,
  })
}

export async function getSubtitlesDoc(pid: string, ep = 1): Promise<SubtitleDoc> {
  const data = await apiRequest<{ doc?: SubtitleDoc; version?: number } | SubtitleDoc>(
    `/projects/${encodeURIComponent(pid)}/subtitles`,
    { query: epQuery(ep), timeoutMs: 8000 },
  )
  const obj = data as { doc?: SubtitleDoc } | null
  if (obj && typeof obj === 'object' && 'doc' in obj) return obj.doc ?? { cues: [] }
  return (data as SubtitleDoc) ?? { cues: [] }
}

export async function getCardsDoc(pid: string, ep = 1): Promise<CardsDoc> {
  const data = await apiRequest<{ doc?: CardsDoc; version?: number } | CardsDoc>(
    `/projects/${encodeURIComponent(pid)}/cards`,
    { query: epQuery(ep), timeoutMs: 8000 },
  )
  const obj = data as { doc?: CardsDoc } | null
  if (obj && typeof obj === 'object' && 'doc' in obj) return obj.doc ?? { cards: [] }
  return (data as CardsDoc) ?? { cards: [] }
}
